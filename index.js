const APP_NAME = '通知系统';
const COOKIE_NAME = 'notify_session';
const TIMEZONE = 'Asia/Shanghai';
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = '123456';
const DEFAULT_SETTINGS = {
  registrationMode: 'open', // open | closed | invite
  siteTitle: APP_NAME,
};

const SHIFT_PRESETS = {
  day: { label: '白班', start: '07:55', end: '16:00', notifyOnStart: true, notifyOnEnd: true },
  night: { label: '夜班', start: '00:00', end: '07:45', notifyOnStart: true, notifyOnEnd: true },
  middle: { label: '中班', start: '15:30', end: '23:45', notifyOnStart: true, notifyOnEnd: true },
  rest: { label: '休息', start: '00:00', end: '23:59', notifyOnStart: false, notifyOnEnd: false },
};

export default {
  async fetch(request, env, ctx) {
    await bootstrap(env);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (url.pathname === '/health') return json({ ok: true, app: APP_NAME });
    if (url.pathname === '/login' && method === 'GET') return handleLoginPage(request, env);
    if (url.pathname === '/login' && method === 'POST') return handleLogin(request, env);
    if (url.pathname === '/logout') return handleLogout();
    if (url.pathname === '/register' && method === 'GET') return handleRegisterPage(request, env);
    if (url.pathname === '/register' && method === 'POST') return handleRegister(request, env);
    if (url.pathname === '/schedule-preview' && method === 'POST') return withUser(request, env, (user) => handleSchedulePreview(request, env, user));

    if (url.pathname === '/') return withUser(request, env, (user) => handleDashboard(request, env, user), { redirectToLogin: true });
    if (url.pathname === '/notifications' && method === 'POST') return withUser(request, env, (user) => handleSaveNotification(request, env, user), { redirectToLogin: true });
    if (url.pathname === '/notifications/toggle' && method === 'POST') return withUser(request, env, (user) => handleToggleNotification(request, env, user), { redirectToLogin: true });
    if (url.pathname === '/notifications/delete' && method === 'POST') return withUser(request, env, (user) => handleDeleteNotification(request, env, user), { redirectToLogin: true });
    if (url.pathname === '/notifications/test' && method === 'POST') return withUser(request, env, (user) => handleTestNotification(request, env, user), { redirectToLogin: true });
    if (url.pathname === '/settings' && method === 'POST') return withUser(request, env, (user) => handleSaveProfileAndChannels(request, env, user), { redirectToLogin: true });

    if (url.pathname === '/admin' && method === 'GET') return withAdmin(request, env, (user) => handleAdminPage(request, env, user));
    if (url.pathname === '/admin/settings' && method === 'POST') return withAdmin(request, env, (user) => handleAdminSettings(request, env, user));
    if (url.pathname === '/admin/invites/generate' && method === 'POST') return withAdmin(request, env, (user) => handleGenerateInvites(request, env, user));

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    await bootstrap(env);
    await runDueNotifications(env, controller.scheduledTime || Date.now());
  },
};

async function bootstrap(env) {
  const ready = await kvGet(env, 'meta:bootstrapped');
  if (ready === '1') return;

  const users = (await loadJson(env, 'users:list', []));
  let admin = users.find((x) => x.username === DEFAULT_ADMIN_USERNAME);
  if (!admin) {
    admin = {
      id: crypto.randomUUID(),
      username: DEFAULT_ADMIN_USERNAME,
      passwordHash: await sha256(DEFAULT_ADMIN_PASSWORD),
      role: 'admin',
      inviteCodeUsed: null,
      createdAt: new Date().toISOString(),
    };
    users.push(admin);
    await saveJson(env, 'users:list', users);
    await saveJson(env, `user:${admin.id}`, admin);
  }

  const settings = await loadJson(env, 'app:settings', null);
  if (!settings) await saveJson(env, 'app:settings', DEFAULT_SETTINGS);

  await kvPut(env, 'meta:bootstrapped', '1');
}

async function withUser(request, env, handler, options = {}) {
  const user = await getCurrentUser(request, env);
  if (!user) {
    if (options.redirectToLogin) return redirect('/login');
    return json({ error: '未登录' }, 401);
  }
  return handler(user);
}

async function withAdmin(request, env, handler) {
  return withUser(request, env, async (user) => {
    if (user.role !== 'admin') return new Response('Forbidden', { status: 403 });
    return handler(user);
  }, { redirectToLogin: true });
}

async function handleLoginPage(request, env) {
  const user = await getCurrentUser(request, env);
  if (user) return redirect('/');
  const settings = await loadJson(env, 'app:settings', DEFAULT_SETTINGS);
  return html(renderAuthPage({ mode: 'login', settings }));
}

async function handleRegisterPage(request, env) {
  const settings = await loadJson(env, 'app:settings', DEFAULT_SETTINGS);
  return html(renderAuthPage({ mode: 'register', settings }));
}

async function handleLogin(request, env) {
  const form = await request.formData();
  const username = String(form.get('username') || '').trim();
  const password = String(form.get('password') || '');
  const user = await findUserByUsername(env, username);
  if (!user || user.passwordHash !== await sha256(password)) {
    return html(renderAuthPage({ mode: 'login', settings: await loadJson(env, 'app:settings', DEFAULT_SETTINGS), error: '用户名或密码错误。' }), 401);
  }

  const session = {
    id: crypto.randomUUID(),
    userId: user.id,
    createdAt: new Date().toISOString(),
  };
  await saveJson(env, `session:${session.id}`, session, { expirationTtl: 60 * 60 * 24 * 30 });
  return redirect('/', makeSessionCookie(session.id));
}

async function handleRegister(request, env) {
  const settings = await loadJson(env, 'app:settings', DEFAULT_SETTINGS);
  if (settings.registrationMode === 'closed') {
    return html(renderAuthPage({ mode: 'register', settings, error: '当前已关闭注册。' }), 403);
  }

  const form = await request.formData();
  const username = String(form.get('username') || '').trim();
  const password = String(form.get('password') || '');
  const inviteCode = String(form.get('inviteCode') || '').trim();

  if (!username || !password) {
    return html(renderAuthPage({ mode: 'register', settings, error: '用户名和密码不能为空。' }), 400);
  }
  if (await findUserByUsername(env, username)) {
    return html(renderAuthPage({ mode: 'register', settings, error: '用户名已存在。' }), 400);
  }

  let inviteRecord = null;
  if (settings.registrationMode === 'invite') {
    inviteRecord = await findInvite(env, inviteCode);
    if (!inviteRecord || inviteRecord.used) {
      return html(renderAuthPage({ mode: 'register', settings, error: '邀请码无效或已使用。' }), 400);
    }
  }

  const user = {
    id: crypto.randomUUID(),
    username,
    passwordHash: await sha256(password),
    role: 'user',
    inviteCodeUsed: inviteRecord?.code || null,
    createdAt: new Date().toISOString(),
  };
  await persistUser(env, user);

  if (inviteRecord) {
    inviteRecord.used = true;
    inviteRecord.usedBy = user.username;
    inviteRecord.usedAt = new Date().toISOString();
    await saveInvite(env, inviteRecord);
  }

  const session = { id: crypto.randomUUID(), userId: user.id, createdAt: new Date().toISOString() };
  await saveJson(env, `session:${session.id}`, session, { expirationTtl: 60 * 60 * 24 * 30 });
  return redirect('/', makeSessionCookie(session.id));
}

async function handleDashboard(request, env, user) {
  const url = new URL(request.url);
  const notifications = await listUserNotifications(env, user.id);
  const channels = await loadJson(env, `channels:${user.id}`, { wecomWebhook: '', webhooks: [] });
  const activeTab = url.searchParams.get('tab') || 'list';
  const editId = url.searchParams.get('edit') || '';
  const editing = notifications.find((x) => x.id === editId) || null;
  return html(renderDashboardPage({ user, notifications, channels, activeTab, editing }));
}

async function handleAdminPage(request, env, user) {
  const settings = await loadJson(env, 'app:settings', DEFAULT_SETTINGS);
  const users = await loadJson(env, 'users:list', []);
  const invites = await loadJson(env, 'invites:list', []);
  return html(renderAdminPage({ user, settings, users, invites }));
}

async function handleSaveProfileAndChannels(request, env, user) {
  const form = await request.formData();
  const action = String(form.get('action') || 'channels');

  if (action === 'profile') {
    const username = String(form.get('username') || '').trim();
    const password = String(form.get('password') || '');
    if (!username) return redirect('/?tab=settings&error=用户名不能为空');

    const existing = await findUserByUsername(env, username);
    if (existing && existing.id !== user.id) return redirect('/?tab=settings&error=用户名已存在');

    user.username = username;
    if (password) user.passwordHash = await sha256(password);
    await persistUser(env, user);
    return redirect('/?tab=settings&success=账户信息已保存');
  }

  const wecomWebhook = String(form.get('wecomWebhook') || '').trim();
  const webhookText = String(form.get('webhooks') || '').trim();
  const webhooks = webhookText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  await saveJson(env, `channels:${user.id}`, { wecomWebhook, webhooks });
  return redirect('/?tab=settings&success=通知设置已保存');
}

async function handleSaveNotification(request, env, user) {
  const form = await request.formData();
  const id = String(form.get('id') || '').trim() || crypto.randomUUID();
  const type = String(form.get('type') || 'normal');
  const name = String(form.get('name') || '').trim();
  const content = String(form.get('content') || '').trim();
  const startDate = String(form.get('startDate') || '').trim();
  const enabled = form.get('enabled') === 'on';

  if (!name || !startDate) return redirect('/?error=通知名称和开始日期不能为空');

  let notification = await loadJson(env, `notification:${id}`, null);
  if (notification && notification.userId !== user.id) return new Response('Forbidden', { status: 403 });
  if (!notification) notification = { id, userId: user.id, createdAt: new Date().toISOString() };

  notification.name = name;
  notification.type = type;
  notification.content = content;
  notification.startDate = startDate;
  notification.enabled = enabled;
  notification.updatedAt = new Date().toISOString();

  if (type === 'normal') {
    notification.normal = parseNormalRule(form);
    notification.shift = null;
  } else {
    notification.shift = parseShiftRule(form);
    notification.normal = null;
  }

  await saveNotification(env, notification);
  return redirect('/?success=通知已保存');
}

async function handleToggleNotification(request, env, user) {
  const form = await request.formData();
  const id = String(form.get('id') || '');
  const notification = await loadJson(env, `notification:${id}`, null);
  if (!notification || notification.userId !== user.id) return new Response('Not found', { status: 404 });
  notification.enabled = !notification.enabled;
  notification.updatedAt = new Date().toISOString();
  await saveNotification(env, notification);
  return redirect('/');
}

async function handleDeleteNotification(request, env, user) {
  const form = await request.formData();
  const id = String(form.get('id') || '');
  const notification = await loadJson(env, `notification:${id}`, null);
  if (!notification || notification.userId !== user.id) return new Response('Not found', { status: 404 });

  const list = await loadJson(env, `notifications:${user.id}`, []);
  await saveJson(env, `notifications:${user.id}`, list.filter((x) => x !== id));
  await env.SUBSCRIPTIONS_KV.delete(`notification:${id}`);
  return redirect('/?success=通知已删除');
}

async function handleTestNotification(request, env, user) {
  const form = await request.formData();
  const id = String(form.get('id') || '');
  const notification = await loadJson(env, `notification:${id}`, null);
  if (!notification || notification.userId !== user.id) return new Response('Not found', { status: 404 });

  const now = new Date();
  await dispatchNotification(env, user, notification, {
    title: `[测试] ${notification.name}`,
    content: notification.content || '这是一条测试通知。',
    triggerType: 'manual-test',
    now,
  });

  return redirect('/?success=测试通知已发送');
}

async function handleSchedulePreview(request, env, user) {
  const form = await request.formData();
  const type = String(form.get('type') || 'normal');
  let lines = [];

  if (type === 'normal') {
    const temp = {
      id: 'preview',
      userId: user.id,
      type,
      name: String(form.get('name') || '预览通知'),
      content: String(form.get('content') || ''),
      startDate: String(form.get('startDate') || ''),
      enabled: true,
      normal: parseNormalRule(form),
    };
    lines = previewNormalOccurrences(temp, 8);
  } else {
    const temp = {
      id: 'preview',
      userId: user.id,
      type,
      name: String(form.get('name') || '预览通知'),
      content: String(form.get('content') || ''),
      startDate: String(form.get('startDate') || ''),
      enabled: true,
      shift: parseShiftRule(form),
    };
    lines = previewShiftOccurrences(temp, 12);
  }

  return json({ lines });
}

async function handleAdminSettings(request, env, user) {
  const form = await request.formData();
  const settings = await loadJson(env, 'app:settings', DEFAULT_SETTINGS);
  settings.registrationMode = String(form.get('registrationMode') || 'open');
  await saveJson(env, 'app:settings', settings);
  return redirect('/admin?success=系统设置已保存');
}

async function handleGenerateInvites(request, env, user) {
  const form = await request.formData();
  const count = Math.max(1, Math.min(100, Number(form.get('count') || '10')));
  const invites = await loadJson(env, 'invites:list', []);
  const generated = [];
  for (let i = 0; i < count; i++) {
    const record = {
      code: buildInviteCode(),
      used: false,
      createdAt: new Date().toISOString(),
      usedBy: null,
      usedAt: null,
    };
    invites.unshift(record);
    generated.push(record.code);
  }
  await saveJson(env, 'invites:list', invites);
  return redirect(`/admin?success=已生成${count}个邀请码`);
}

async function handleLogout() {
  const headers = new Headers({ Location: '/login' });
  headers.append('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax`);
  return new Response(null, { status: 302, headers });
}

async function runDueNotifications(env, nowMs) {
  const users = await loadJson(env, 'users:list', []);
  const now = new Date(nowMs);
  const minuteStamp = formatLocalDateTime(now).slice(0, 16);

  for (const user of users) {
    const notifications = await listUserNotifications(env, user.id);
    for (const notification of notifications) {
      if (!notification.enabled) continue;
      const triggers = notification.type === 'shift'
        ? getShiftTriggersForMinute(notification, now)
        : getNormalTriggersForMinute(notification, now);

      for (const trigger of triggers) {
        const dedupeKey = `sent:${notification.id}:${trigger.kind}:${minuteStamp}`;
        if (await kvGet(env, dedupeKey)) continue;
        await dispatchNotification(env, user, notification, { ...trigger, now });
        await kvPut(env, dedupeKey, '1', { expirationTtl: 60 * 60 * 24 * 40 });
      }
    }
  }
}

function getNormalTriggersForMinute(notification, now) {
  const rule = notification.normal;
  if (!rule) return [];
  const local = getLocalParts(now);
  const start = parseDate(notification.startDate);
  if (!start) return [];
  const startLocal = getLocalParts(start);
  if (local.date < startLocal.date) return [];
  if (local.time !== rule.time) return [];

  const result = [];
  const weekday = local.weekday;
  const monthDay = local.day;
  const startMonthDay = `${pad(startLocal.month)}-${pad(startLocal.day)}`;
  const currentMonthDay = `${pad(local.month)}-${pad(local.day)}`;

  switch (rule.repeatType) {
    case 'once':
      if (local.date === startLocal.date) result.push({ kind: 'normal-once', title: notification.name, content: notification.content || notification.name, triggerType: 'single' });
      break;
    case 'daily':
      result.push({ kind: 'normal-daily', title: notification.name, content: notification.content || notification.name, triggerType: 'daily' });
      break;
    case 'weekly':
      if ((rule.weekDays || []).includes(String(weekday))) result.push({ kind: `normal-weekly-${weekday}`, title: notification.name, content: notification.content || notification.name, triggerType: 'weekly' });
      break;
    case 'monthly':
      if (Number(rule.monthDay) === monthDay) result.push({ kind: `normal-monthly-${monthDay}`, title: notification.name, content: notification.content || notification.name, triggerType: 'monthly' });
      break;
    case 'yearly':
      if (currentMonthDay === startMonthDay) result.push({ kind: `normal-yearly-${currentMonthDay}`, title: notification.name, content: notification.content || notification.name, triggerType: 'yearly' });
      break;
    case 'lunar': {
      const target = getLunarMonthDayLabel(start);
      const current = getLunarMonthDayLabel(now);
      if (target && current && target === current) result.push({ kind: `normal-lunar-${current}`, title: notification.name, content: notification.content || notification.name, triggerType: 'lunar' });
      break;
    }
  }
  return result;
}

function getShiftTriggersForMinute(notification, now) {
  const shift = notification.shift;
  if (!shift?.days?.length) return [];
  const start = parseDate(shift.startDate || notification.startDate);
  if (!start) return [];
  const local = getLocalParts(now);
  const startLocal = getLocalParts(start);
  if (local.date < startLocal.date) return [];

  const diffDays = daysBetweenLocal(start, now);
  const cycleIndex = diffDays % shift.cycleDays;
  const dayConfig = shift.days.find((d) => Number(d.dayIndex) === cycleIndex);
  if (!dayConfig) return [];

  const items = [];
  if (dayConfig.notifyOnStart && local.time === dayConfig.startTime) {
    items.push({
      kind: `shift-start-${cycleIndex}`,
      title: `${notification.name} - ${dayConfig.shiftTypeLabel}上班提醒`,
      content: notification.content || `${dayConfig.shiftTypeLabel}上班时间到了（${dayConfig.startTime}）。`,
      triggerType: 'shift-start',
    });
  }
  if (dayConfig.notifyOnEnd && local.time === dayConfig.endTime) {
    items.push({
      kind: `shift-end-${cycleIndex}`,
      title: `${notification.name} - ${dayConfig.shiftTypeLabel}下班提醒`,
      content: notification.content || `${dayConfig.shiftTypeLabel}下班时间到了（${dayConfig.endTime}）。`,
      triggerType: 'shift-end',
    });
  }
  return items;
}

async function dispatchNotification(env, user, notification, trigger) {
  const channels = await loadJson(env, `channels:${user.id}`, { wecomWebhook: '', webhooks: [] });
  const text = [trigger.title, trigger.content, `通知名称：${notification.name}`, `触发方式：${trigger.triggerType}`, `时间：${formatLocalDateTime(trigger.now)}`].join('\n');

  const results = [];
  if (channels.wecomWebhook) results.push(sendWecom(channels.wecomWebhook, text));
  for (const webhook of channels.webhooks || []) {
    results.push(sendWebhook(webhook, {
      title: trigger.title,
      content: trigger.content,
      notification,
      triggerType: trigger.triggerType,
      time: formatLocalDateTime(trigger.now),
      user: { id: user.id, username: user.username },
    }));
  }
  await Promise.allSettled(results);
}

function parseNormalRule(form) {
  const repeatType = String(form.get('repeatType') || 'once');
  const weekDays = form.getAll('weekDays').map((x) => String(x));
  return {
    repeatType,
    time: String(form.get('time') || '08:00'),
    weekDays,
    monthDay: Number(form.get('monthDay') || 1),
    lunarEnabled: form.get('lunarEnabled') === 'on',
  };
}

function parseShiftRule(form) {
  const cycleDays = Math.max(1, Math.min(30, Number(form.get('cycleDays') || '1')));
  const startDate = String(form.get('shiftStartDate') || form.get('startDate') || '').trim();
  const days = [];
  for (let i = 0; i < cycleDays; i++) {
    const shiftType = String(form.get(`shiftType_${i}`) || 'day');
    const preset = SHIFT_PRESETS[shiftType] || SHIFT_PRESETS.day;
    days.push({
      dayIndex: i,
      shiftType,
      shiftTypeLabel: preset.label,
      startTime: String(form.get(`startTime_${i}`) || preset.start),
      endTime: String(form.get(`endTime_${i}`) || preset.end),
      notifyOnStart: form.get(`notifyOnStart_${i}`) === 'on',
      notifyOnEnd: form.get(`notifyOnEnd_${i}`) === 'on',
    });
  }
  return { cycleDays, startDate, days };
}

function previewNormalOccurrences(notification, limit = 8) {
  const lines = [];
  const now = new Date();
  let cursor = new Date(now.getTime());
  let safety = 0;
  while (lines.length < limit && safety < 500) {
    const triggers = getNormalTriggersForMinute(notification, cursor);
    if (triggers.length) lines.push(`${formatLocalDateTime(cursor)} · ${triggers[0].triggerType}`);
    cursor = new Date(cursor.getTime() + 60 * 1000);
    safety += 1;
  }
  if (!lines.length) lines.push('未在接下来 500 分钟内匹配到触发时间，请检查设置。');
  return lines;
}

function previewShiftOccurrences(notification, limit = 12) {
  const shift = notification.shift;
  if (!shift?.days?.length) return ['请先填写倒班周期。'];
  const lines = [];
  const start = parseDate(shift.startDate || notification.startDate) || new Date();
  for (let i = 0; i < Math.min(limit, shift.days.length * 2); i++) {
    const day = shift.days[i % shift.days.length];
    const base = addLocalDays(start, i);
    if (day.notifyOnStart) lines.push(`${formatDate(base)} ${day.startTime} · 第${day.dayIndex + 1}天 ${day.shiftTypeLabel}上班`);
    if (lines.length >= limit) break;
    if (day.notifyOnEnd) lines.push(`${formatDate(base)} ${day.endTime} · 第${day.dayIndex + 1}天 ${day.shiftTypeLabel}下班`);
    if (lines.length >= limit) break;
  }
  return lines;
}

function renderAuthPage({ mode, settings, error = '' }) {
  const isRegister = mode === 'register';
  const inviteNeeded = settings.registrationMode === 'invite';
  const registerDisabled = settings.registrationMode === 'closed';
  return layout({
    title: isRegister ? '注册' : '登录',
    body: `
      <div class="auth-shell">
        <div class="card auth-card">
          <h1>${escapeHtml(settings.siteTitle || APP_NAME)}</h1>
          <p class="muted">Cloudflare Workers 版多用户通知系统</p>
          ${error ? `<div class="alert error">${escapeHtml(error)}</div>` : ''}
          <form method="post" action="${isRegister ? '/register' : '/login'}" class="stack">
            <label>用户名<input name="username" required autocomplete="username"></label>
            <label>密码<input type="password" name="password" required autocomplete="current-password"></label>
            ${isRegister && inviteNeeded ? '<label>邀请码<input name="inviteCode" required></label>' : ''}
            <button class="primary" type="submit">${isRegister ? '注册' : '登录'}</button>
          </form>
          <div class="auth-actions">
            ${isRegister ? '<a href="/login">已有账号？去登录</a>' : (!registerDisabled ? '<a href="/register">没有账号？去注册</a>' : '<span class="muted">当前关闭注册</span>')}
          </div>
          <div class="tip">默认管理员：admin / 123456</div>
        </div>
      </div>
    `,
  });
}

function renderDashboardPage({ user, notifications, channels, activeTab, editing }) {
  const noticeRows = notifications.map(renderNotificationRow).join('') || '<tr><td colspan="6" class="muted center">暂无通知</td></tr>';
  const edit = editing || defaultNotificationForm();
  return layout({
    title: APP_NAME,
    body: `
      <div class="app-shell">
        ${renderSidebar(user, activeTab)}
        <main class="content">
          <section class="hero">
            <div>
              <h1>${APP_NAME}</h1>
              <p class="muted">支持普通通知、倒班通知、多用户、企业微信与自定义 Webhook。</p>
            </div>
            <div class="hero-actions">
              <a class="ghost" href="/?tab=form">添加新通知</a>
              ${user.role === 'admin' ? '<a class="ghost" href="/admin">管理员后台</a>' : ''}
            </div>
          </section>

          ${activeTab === 'list' ? `
          <section class="card">
            <div class="section-head">
              <h2>通知列表</h2>
              <span class="badge">${notifications.length} 项</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr><th>通知名称</th><th>通知类型</th><th>开始日期</th><th>提醒内容</th><th>状态</th><th>操作</th></tr>
                </thead>
                <tbody>${noticeRows}</tbody>
              </table>
            </div>
          </section>` : ''}

          ${activeTab === 'form' ? renderNotificationForm(edit) : ''}
          ${activeTab === 'settings' ? renderSettings(user, channels) : ''}
        </main>
      </div>
      ${dashboardScripts()}
    `,
  });
}

function renderAdminPage({ user, settings, users, invites }) {
  const inviteRows = invites.slice(0, 100).map((item) => `
    <tr>
      <td><code>${escapeHtml(item.code)}</code></td>
      <td>${item.used ? '<span class="danger-text">已使用</span>' : '<span class="ok-text">未使用</span>'}</td>
      <td>${escapeHtml(item.usedBy || '-')}</td>
      <td>${escapeHtml(item.usedAt || '-')}</td>
    </tr>
  `).join('') || '<tr><td colspan="4" class="muted center">暂无邀请码</td></tr>';
  const userRows = users.map((u) => `
    <tr>
      <td>${escapeHtml(u.username)}</td>
      <td>${escapeHtml(u.role)}</td>
      <td>${escapeHtml(u.createdAt)}</td>
    </tr>
  `).join('');

  return layout({
    title: '管理员后台',
    body: `
      <div class="app-shell">
        ${renderSidebar(user, 'admin')}
        <main class="content">
          <section class="hero">
            <div>
              <h1>管理员后台面板</h1>
              <p class="muted">注册模式、邀请码、用户概览都在这里统一管理。</p>
            </div>
          </section>

          <section class="grid-2">
            <div class="card">
              <h2>注册设置</h2>
              <form method="post" action="/admin/settings" class="stack">
                <label>注册模式
                  <select name="registrationMode">
                    <option value="open" ${settings.registrationMode === 'open' ? 'selected' : ''}>开放注册</option>
                    <option value="closed" ${settings.registrationMode === 'closed' ? 'selected' : ''}>关闭注册</option>
                    <option value="invite" ${settings.registrationMode === 'invite' ? 'selected' : ''}>需要邀请码注册</option>
                  </select>
                </label>
                <button class="primary">保存</button>
              </form>
            </div>

            <div class="card">
              <h2>批量生成邀请码</h2>
              <form method="post" action="/admin/invites/generate" class="inline-form">
                <input type="number" name="count" min="1" max="100" value="10">
                <button class="primary">一键生成</button>
              </form>
              <p class="muted">每个邀请码只能使用一次。</p>
            </div>
          </section>

          <section class="card">
            <h2>用户列表</h2>
            <div class="table-wrap">
              <table><thead><tr><th>用户名</th><th>角色</th><th>创建时间</th></tr></thead><tbody>${userRows}</tbody></table>
            </div>
          </section>

          <section class="card">
            <h2>邀请码</h2>
            <div class="table-wrap">
              <table><thead><tr><th>邀请码</th><th>状态</th><th>使用者</th><th>使用时间</th></tr></thead><tbody>${inviteRows}</tbody></table>
            </div>
          </section>
        </main>
      </div>
    `,
  });
}

function renderSidebar(user, activeTab) {
  return `
    <aside class="sidebar">
      <div class="brand">${APP_NAME}</div>
      <nav>
        <a class="${activeTab === 'list' ? 'active' : ''}" href="/?tab=list">通知列表</a>
        <a class="${activeTab === 'form' ? 'active' : ''}" href="/?tab=form">添加新通知</a>
        <a class="${activeTab === 'settings' ? 'active' : ''}" href="/?tab=settings">通知设置</a>
        ${user.role === 'admin' ? `<a class="${activeTab === 'admin' ? 'active' : ''}" href="/admin">管理员后台</a>` : ''}
      </nav>
      <div class="sidebar-foot">
        <div>${escapeHtml(user.username)}</div>
        <a href="/logout">退出</a>
      </div>
    </aside>
  `;
}

function renderNotificationRow(item) {
  return `
    <tr>
      <td>${escapeHtml(item.name)}</td>
      <td>${item.type === 'shift' ? '倒班通知' : '普通通知'}</td>
      <td>${escapeHtml(item.startDate)}</td>
      <td>${escapeHtml((item.content || '').slice(0, 50) || '-')}</td>
      <td>${item.enabled ? '<span class="ok-text">启用</span>' : '<span class="danger-text">停用</span>'}</td>
      <td>
        <div class="action-row">
          <a class="mini" href="/?tab=form&edit=${encodeURIComponent(item.id)}">编辑</a>
          <form method="post" action="/notifications/toggle"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="mini">${item.enabled ? '停用' : '启用'}</button></form>
          <form method="post" action="/notifications/test"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="mini">测试</button></form>
          <form method="post" action="/notifications/delete" onsubmit="return confirm('确认删除这个通知？')"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><button class="mini danger">删除</button></form>
        </div>
      </td>
    </tr>
  `;
}

function renderNotificationForm(edit) {
  const type = edit.type || 'normal';
  const normal = edit.normal || { repeatType: 'once', time: '08:00', weekDays: [], monthDay: 1, lunarEnabled: false };
  const shift = edit.shift || buildDefaultShiftRule(4);
  const weekOptions = [
    ['1', '周一'], ['2', '周二'], ['3', '周三'], ['4', '周四'], ['5', '周五'], ['6', '周六'], ['0', '周日'],
  ];
  return `
    <section class="card">
      <div class="section-head">
        <h2>${edit.id ? '编辑通知' : '添加新通知'}</h2>
      </div>
      <form method="post" action="/notifications" class="stack" id="notificationForm">
        <input type="hidden" name="id" value="${escapeHtml(edit.id || '')}">
        <div class="grid-2">
          <label>通知名称 *<input name="name" required value="${escapeHtml(edit.name || '')}"></label>
          <label>通知类型
            <select name="type" id="typeSelect">
              <option value="normal" ${type === 'normal' ? 'selected' : ''}>普通通知</option>
              <option value="shift" ${type === 'shift' ? 'selected' : ''}>倒班通知</option>
            </select>
          </label>
          <label>开始日期 *<input type="date" name="startDate" required value="${escapeHtml(edit.startDate || formatDate(new Date()))}"></label>
          <label>提醒内容<textarea name="content" rows="3">${escapeHtml(edit.content || '')}</textarea></label>
        </div>
        <label class="checkbox-line"><input type="checkbox" name="enabled" ${edit.enabled !== false ? 'checked' : ''}> 启用该通知</label>

        <div id="normalPanel" class="${type === 'normal' ? '' : 'hidden'}">
          <h3>普通通知</h3>
          <div class="grid-2">
            <label>重复模式
              <select name="repeatType" id="repeatTypeSelect">
                <option value="once" ${normal.repeatType === 'once' ? 'selected' : ''}>单次</option>
                <option value="daily" ${normal.repeatType === 'daily' ? 'selected' : ''}>按天重复</option>
                <option value="weekly" ${normal.repeatType === 'weekly' ? 'selected' : ''}>自定义周几</option>
                <option value="monthly" ${normal.repeatType === 'monthly' ? 'selected' : ''}>按月重复</option>
                <option value="yearly" ${normal.repeatType === 'yearly' ? 'selected' : ''}>按年重复</option>
                <option value="lunar" ${normal.repeatType === 'lunar' ? 'selected' : ''}>农历重复</option>
              </select>
            </label>
            <label>提醒时间<input type="time" name="time" value="${escapeHtml(normal.time || '08:00')}"></label>
          </div>
          <div id="weeklyBox" class="week-box ${normal.repeatType === 'weekly' ? '' : 'hidden'}">
            ${weekOptions.map(([value, label]) => `<label class="checkbox-pill"><input type="checkbox" name="weekDays" value="${value}" ${(normal.weekDays || []).includes(value) ? 'checked' : ''}> ${label}</label>`).join('')}
          </div>
          <div id="monthlyBox" class="${normal.repeatType === 'monthly' ? '' : 'hidden'}">
            <label>每月第几天<input type="number" name="monthDay" min="1" max="31" value="${Number(normal.monthDay || 1)}"></label>
          </div>
          <label class="checkbox-line"><input type="checkbox" name="lunarEnabled" ${normal.lunarEnabled ? 'checked' : ''}> 启用农历信息展示</label>
        </div>

        <div id="shiftPanel" class="${type === 'shift' ? '' : 'hidden'}">
          <h3>倒班通知</h3>
          <div class="grid-2">
            <label>倒班周期（1-30天）<input type="number" id="cycleDaysInput" name="cycleDays" min="1" max="30" value="${shift.cycleDays}"></label>
            <label>倒班开始日期<input type="date" name="shiftStartDate" value="${escapeHtml(shift.startDate || edit.startDate || formatDate(new Date()))}"></label>
          </div>
          <div class="muted">班次默认值：白班 07:55-16:00；夜班 00:00-07:45；中班 15:30-23:45；休息 00:00-23:59。</div>
          <div id="shiftDaysWrap">${renderShiftDayEditors(shift.cycleDays, shift.days)}</div>
        </div>

        <div class="button-row">
          <button class="secondary" type="button" id="previewBtn">预览近期触发时间</button>
          <button class="primary" type="submit">保存</button>
        </div>
        <pre id="previewOutput" class="preview-box hidden"></pre>
      </form>
    </section>
  `;
}

function renderShiftDayEditors(cycleDays, existingDays = []) {
  const byIndex = new Map(existingDays.map((d) => [Number(d.dayIndex), d]));
  let htmlStr = '<div class="shift-grid">';
  for (let i = 0; i < cycleDays; i++) {
    const day = byIndex.get(i) || deriveShiftDay('day', i);
    htmlStr += `
      <div class="shift-card">
        <div class="shift-title">第 ${i + 1} 天</div>
        <label>班次类型
          <select name="shiftType_${i}" class="shift-type-select" data-index="${i}">
            ${Object.entries(SHIFT_PRESETS).map(([key, value]) => `<option value="${key}" ${day.shiftType === key ? 'selected' : ''}>${value.label}</option>`).join('')}
          </select>
        </label>
        <div class="grid-2 compact">
          <label>上班时间<input type="time" name="startTime_${i}" value="${escapeHtml(day.startTime)}"></label>
          <label>下班时间<input type="time" name="endTime_${i}" value="${escapeHtml(day.endTime)}"></label>
        </div>
        <label class="checkbox-line"><input type="checkbox" name="notifyOnStart_${i}" ${day.notifyOnStart ? 'checked' : ''}> 上班提醒</label>
        <label class="checkbox-line"><input type="checkbox" name="notifyOnEnd_${i}" ${day.notifyOnEnd ? 'checked' : ''}> 下班提醒</label>
      </div>
    `;
  }
  htmlStr += '</div>';
  return htmlStr;
}

function renderSettings(user, channels) {
  return `
    <section class="grid-2">
      <div class="card">
        <h2>账户设置</h2>
        <form method="post" action="/settings" class="stack">
          <input type="hidden" name="action" value="profile">
          <label>用户名<input name="username" value="${escapeHtml(user.username)}"></label>
          <label>新密码<input type="password" name="password" placeholder="留空表示不修改"></label>
          <button class="primary">保存账户</button>
        </form>
      </div>

      <div class="card">
        <h2>通知设置（可多选）</h2>
        <form method="post" action="/settings" class="stack">
          <input type="hidden" name="action" value="channels">
          <label>企业微信 Webhook<input name="wecomWebhook" value="${escapeHtml(channels.wecomWebhook || '')}" placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?... "></label>
          <label>自定义 Webhook（每行一个）<textarea name="webhooks" rows="6" placeholder="https://example.com/webhook-a&#10;https://example.com/webhook-b">${escapeHtml((channels.webhooks || []).join('\n'))}</textarea></label>
          <button class="primary">保存通知设置</button>
        </form>
      </div>
    </section>
  `;
}

function layout({ title, body }) {
  return `<!doctype html>
  <html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>${baseCss()}</style>
  </head>
  <body>${body}</body></html>`;
}

function dashboardScripts() {
  return `<script>
    const SHIFT_PRESETS = ${JSON.stringify(SHIFT_PRESETS)};
    const typeSelect = document.getElementById('typeSelect');
    const normalPanel = document.getElementById('normalPanel');
    const shiftPanel = document.getElementById('shiftPanel');
    const repeatTypeSelect = document.getElementById('repeatTypeSelect');
    const weeklyBox = document.getElementById('weeklyBox');
    const monthlyBox = document.getElementById('monthlyBox');
    const cycleDaysInput = document.getElementById('cycleDaysInput');
    const shiftDaysWrap = document.getElementById('shiftDaysWrap');
    const previewBtn = document.getElementById('previewBtn');
    const previewOutput = document.getElementById('previewOutput');
    const form = document.getElementById('notificationForm');

    function toggleTypePanel() {
      if (!typeSelect) return;
      normalPanel.classList.toggle('hidden', typeSelect.value !== 'normal');
      shiftPanel.classList.toggle('hidden', typeSelect.value !== 'shift');
    }

    function toggleRepeatBoxes() {
      if (!repeatTypeSelect) return;
      weeklyBox.classList.toggle('hidden', repeatTypeSelect.value !== 'weekly');
      monthlyBox.classList.toggle('hidden', repeatTypeSelect.value !== 'monthly');
    }

    function renderShiftDays() {
      if (!cycleDaysInput || !shiftDaysWrap) return;
      const count = Math.max(1, Math.min(30, Number(cycleDaysInput.value || 1)));
      const current = [...shiftDaysWrap.querySelectorAll('.shift-card')].map((card, idx) => ({
        shiftType: card.querySelector('[name="shiftType_' + idx + '"]')?.value || 'day',
        startTime: card.querySelector('[name="startTime_' + idx + '"]')?.value || '07:55',
        endTime: card.querySelector('[name="endTime_' + idx + '"]')?.value || '16:00',
        notifyOnStart: !!card.querySelector('[name="notifyOnStart_' + idx + '"]')?.checked,
        notifyOnEnd: !!card.querySelector('[name="notifyOnEnd_' + idx + '"]')?.checked,
      }));
      let html = '<div class="shift-grid">';
      for (let i = 0; i < count; i++) {
        const day = current[i] || { shiftType: 'day', startTime: '07:55', endTime: '16:00', notifyOnStart: true, notifyOnEnd: true };
        html += '<div class="shift-card">'
          + '<div class="shift-title">第 ' + (i + 1) + ' 天</div>'
          + '<label>班次类型<select name="shiftType_' + i + '" class="shift-type-select" data-index="' + i + '">' + Object.entries(SHIFT_PRESETS).map(([k,v]) => '<option value="' + k + '" ' + (day.shiftType === k ? 'selected' : '') + '>' + v.label + '</option>').join('') + '</select></label>'
          + '<div class="grid-2 compact">'
          + '<label>上班时间<input type="time" name="startTime_' + i + '" value="' + day.startTime + '"></label>'
          + '<label>下班时间<input type="time" name="endTime_' + i + '" value="' + day.endTime + '"></label>'
          + '</div>'
          + '<label class="checkbox-line"><input type="checkbox" name="notifyOnStart_' + i + '" ' + (day.notifyOnStart ? 'checked' : '') + '> 上班提醒</label>'
          + '<label class="checkbox-line"><input type="checkbox" name="notifyOnEnd_' + i + '" ' + (day.notifyOnEnd ? 'checked' : '') + '> 下班提醒</label>'
          + '</div>';
      }
      html += '</div>';
      shiftDaysWrap.innerHTML = html;
      attachShiftTypeHandlers();
    }

    function applyPreset(select) {
      const idx = select.dataset.index;
      const preset = SHIFT_PRESETS[select.value];
      const start = form.querySelector('[name="startTime_' + idx + '"]');
      const end = form.querySelector('[name="endTime_' + idx + '"]');
      const ns = form.querySelector('[name="notifyOnStart_' + idx + '"]');
      const ne = form.querySelector('[name="notifyOnEnd_' + idx + '"]');
      if (start) start.value = preset.start;
      if (end) end.value = preset.end;
      if (ns) ns.checked = !!preset.notifyOnStart;
      if (ne) ne.checked = !!preset.notifyOnEnd;
    }

    function attachShiftTypeHandlers() {
      shiftDaysWrap.querySelectorAll('.shift-type-select').forEach(select => {
        select.addEventListener('change', () => applyPreset(select));
      });
    }

    if (typeSelect) typeSelect.addEventListener('change', toggleTypePanel);
    if (repeatTypeSelect) repeatTypeSelect.addEventListener('change', toggleRepeatBoxes);
    if (cycleDaysInput) cycleDaysInput.addEventListener('change', renderShiftDays);
    if (previewBtn) previewBtn.addEventListener('click', async () => {
      const formData = new FormData(form);
      const resp = await fetch('/schedule-preview', { method: 'POST', body: formData });
      const data = await resp.json();
      previewOutput.textContent = (data.lines || []).join('\n');
      previewOutput.classList.remove('hidden');
    });

    toggleTypePanel();
    toggleRepeatBoxes();
    attachShiftTypeHandlers();
  </script>`;
}

function baseCss() {
  return `
    :root{--bg:#0b1020;--panel:#121a2f;--panel-2:#18223d;--text:#eef2ff;--muted:#9aa6c5;--line:#2b385d;--primary:#6d8dff;--danger:#ff6b6b;--ok:#3fc380;}
    *{box-sizing:border-box} body{margin:0;font-family:Inter,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:linear-gradient(180deg,#0b1020,#11182d);color:var(--text)}
    a{color:inherit;text-decoration:none} button,input,select,textarea{font:inherit}
    .auth-shell{min-height:100vh;display:grid;place-items:center;padding:24px}.auth-card{width:min(460px,100%)}
    .app-shell{display:grid;grid-template-columns:250px 1fr;min-height:100vh}.sidebar{padding:20px;border-right:1px solid var(--line);background:rgba(7,10,20,.55);display:flex;flex-direction:column;gap:20px}.brand{font-size:22px;font-weight:800}.sidebar nav{display:grid;gap:10px}.sidebar nav a{padding:12px 14px;border-radius:12px;color:var(--muted)}.sidebar nav a.active,.sidebar nav a:hover{background:var(--panel);color:var(--text)}.sidebar-foot{margin-top:auto;display:grid;gap:10px;color:var(--muted)}
    .content{padding:28px;display:grid;gap:20px}.hero{display:flex;justify-content:space-between;gap:20px;align-items:center}.hero-actions{display:flex;gap:10px;flex-wrap:wrap}
    .card{background:rgba(18,26,47,.95);border:1px solid var(--line);border-radius:18px;padding:20px;box-shadow:0 10px 30px rgba(0,0,0,.18)}
    .grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.compact{gap:10px}.stack{display:grid;gap:14px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.badge{padding:6px 12px;border-radius:999px;background:var(--panel-2);color:var(--muted)}
    label{display:grid;gap:8px;font-size:14px;color:var(--muted)}
    input,select,textarea{width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:#0d1428;color:var(--text)}
    textarea{resize:vertical} button,.ghost{display:inline-flex;align-items:center;justify-content:center;padding:12px 16px;border-radius:12px;border:1px solid var(--line);background:var(--panel-2);color:var(--text);cursor:pointer}.primary{background:var(--primary);border-color:var(--primary);color:white}.secondary{background:#1a2442}.danger{background:transparent;color:var(--danger);border-color:#884444}.mini{padding:8px 10px;font-size:13px}.button-row,.action-row,.inline-form,.week-box{display:flex;gap:10px;flex-wrap:wrap}.checkbox-line{display:flex;align-items:center;gap:10px}.checkbox-line input{width:auto}.checkbox-pill{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--line);border-radius:999px;background:#0d1428}.checkbox-pill input{width:auto}
    .table-wrap{overflow:auto} table{width:100%;border-collapse:collapse} th,td{padding:12px 10px;border-bottom:1px solid var(--line);vertical-align:top;text-align:left} th{color:var(--muted);font-weight:600}.center{text-align:center}.muted{color:var(--muted)} .tip{margin-top:16px;color:var(--muted);font-size:13px}
    .alert{padding:12px 14px;border-radius:12px;margin-bottom:14px}.alert.error{background:rgba(255,107,107,.12);border:1px solid rgba(255,107,107,.32);color:#ffd9d9}
    .ok-text{color:var(--ok)} .danger-text{color:var(--danger)} .hidden{display:none !important}.preview-box{padding:14px;border-radius:14px;background:#0d1428;border:1px solid var(--line);white-space:pre-wrap}.shift-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;margin-top:16px}.shift-card{padding:14px;border-radius:16px;background:#0d1428;border:1px solid var(--line)}.shift-title{font-weight:700;margin-bottom:10px}
    @media (max-width: 960px){.app-shell{grid-template-columns:1fr}.sidebar{border-right:0;border-bottom:1px solid var(--line)}.grid-2{grid-template-columns:1fr}.hero{flex-direction:column;align-items:flex-start}}
  `;
}

function defaultNotificationForm() {
  return {
    id: '',
    type: 'normal',
    name: '',
    content: '',
    startDate: formatDate(new Date()),
    enabled: true,
    normal: { repeatType: 'once', time: '08:00', weekDays: [], monthDay: 1, lunarEnabled: false },
    shift: buildDefaultShiftRule(4),
  };
}

function buildDefaultShiftRule(cycleDays = 4) {
  return {
    cycleDays,
    startDate: formatDate(new Date()),
    days: Array.from({ length: cycleDays }, (_, i) => deriveShiftDay(i === cycleDays - 1 ? 'rest' : 'day', i)),
  };
}

function deriveShiftDay(shiftType, dayIndex) {
  const preset = SHIFT_PRESETS[shiftType] || SHIFT_PRESETS.day;
  return {
    dayIndex,
    shiftType,
    shiftTypeLabel: preset.label,
    startTime: preset.start,
    endTime: preset.end,
    notifyOnStart: preset.notifyOnStart,
    notifyOnEnd: preset.notifyOnEnd,
  };
}

async function getCurrentUser(request, env) {
  const sessionId = getCookie(request.headers.get('Cookie') || '', COOKIE_NAME);
  if (!sessionId) return null;
  const session = await loadJson(env, `session:${sessionId}`, null);
  if (!session) return null;
  return loadJson(env, `user:${session.userId}`, null);
}

async function persistUser(env, user) {
  const users = await loadJson(env, 'users:list', []);
  const idx = users.findIndex((x) => x.id === user.id);
  if (idx >= 0) users[idx] = user;
  else users.push(user);
  await saveJson(env, 'users:list', users);
  await saveJson(env, `user:${user.id}`, user);
}

async function findUserByUsername(env, username) {
  const users = await loadJson(env, 'users:list', []);
  return users.find((x) => x.username === username) || null;
}

async function listUserNotifications(env, userId) {
  const ids = await loadJson(env, `notifications:${userId}`, []);
  const list = [];
  for (const id of ids) {
    const item = await loadJson(env, `notification:${id}`, null);
    if (item) list.push(item);
  }
  list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return list;
}

async function saveNotification(env, notification) {
  const key = `notifications:${notification.userId}`;
  const ids = await loadJson(env, key, []);
  if (!ids.includes(notification.id)) ids.unshift(notification.id);
  await saveJson(env, key, ids);
  await saveJson(env, `notification:${notification.id}`, notification);
}

async function findInvite(env, code) {
  const list = await loadJson(env, 'invites:list', []);
  return list.find((x) => x.code === code) || null;
}

async function saveInvite(env, invite) {
  const list = await loadJson(env, 'invites:list', []);
  const idx = list.findIndex((x) => x.code === invite.code);
  if (idx >= 0) list[idx] = invite;
  else list.unshift(invite);
  await saveJson(env, 'invites:list', list);
}

async function sendWecom(webhook, content) {
  try {
    await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content } }),
    });
  } catch (error) {
    console.error('wecom push failed', error);
  }
}

async function sendWebhook(url, payload) {
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.error('custom webhook push failed', error);
  }
}

function makeSessionCookie(sessionId) {
  return `${COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax`;
}

function getCookie(cookieHeader, name) {
  return cookieHeader.split(';').map((x) => x.trim()).find((x) => x.startsWith(name + '='))?.split('=').slice(1).join('=') || '';
}

function buildInviteCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
}

function getLocalParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
  return {
    year: Number(map.year), month: Number(map.month), day: Number(map.day), hour: Number(map.hour), minute: Number(map.minute),
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${map.hour}:${map.minute}`,
    weekday: weekdayMap[map.weekday],
  };
}

function daysBetweenLocal(start, end) {
  const s = getLocalParts(start);
  const e = getLocalParts(end);
  const a = Date.UTC(s.year, s.month - 1, s.day);
  const b = Date.UTC(e.year, e.month - 1, e.day);
  return Math.floor((b - a) / 86400000);
}

function addLocalDays(date, days) {
  const p = getLocalParts(date);
  return new Date(Date.UTC(p.year, p.month - 1, p.day + days, 0, 0, 0));
}

function parseDate(value) {
  if (!value) return null;
  return new Date(value + 'T00:00:00+08:00');
}

function formatDate(date) {
  const p = getLocalParts(date);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function formatLocalDateTime(date) {
  const p = getLocalParts(date);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

function getLunarMonthDayLabel(date) {
  try {
    const text = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone: TIMEZONE, month: 'long', day: 'numeric' }).format(date);
    return text.replace(/\s/g, '');
  } catch {
    return null;
  }
}

function pad(n) { return String(n).padStart(2, '0'); }

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function html(markup, status = 200) {
  return new Response(markup, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function redirect(location, cookie) {
  const headers = new Headers({ Location: location });
  if (cookie) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

async function loadJson(env, key, fallback = null) {
  const raw = await kvGet(env, key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function saveJson(env, key, data, options = {}) {
  await kvPut(env, key, JSON.stringify(data), options);
}

async function kvGet(env, key) { return env.SUBSCRIPTIONS_KV.get(key); }
async function kvPut(env, key, value, options = {}) { return env.SUBSCRIPTIONS_KV.put(key, value, options); }
