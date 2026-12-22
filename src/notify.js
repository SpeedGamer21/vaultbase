import nodemailer from 'nodemailer';
import { config } from './config.js';
import { repo } from './db.js';
import { NOTIFY_EVENTS } from './schemas.js';

const EVENT_CLASS = {
  backup_failed: 'BackupFailedNotification', restore_failed: 'RestoreFailedNotification', files_missing: 'SnapshotFilesMissingNotification',
  backup_succeeded: 'BackupSucceededNotification', restore_succeeded: 'RestoreSucceededNotification', agent_offline: 'AgentOfflineNotification',
};

export const mailConfigured = () => !!(config.mail.url || config.mail.host);

function transport(url) {
  if (url) return nodemailer.createTransport(url);
  if (config.mail.url) return nodemailer.createTransport(config.mail.url);
  if (!config.mail.host) throw new Error('Mail is not configured (MAIL_HOST or MAIL_URL)');
  return nodemailer.createTransport({
    host: config.mail.host, port: config.mail.port, secure: config.mail.scheme === 'smtps',
    auth: config.mail.username ? { user: config.mail.username, pass: config.mail.password } : undefined,
  });
}
export async function sendMail(to, subject, text, smtpUrl) {
  await transport(smtpUrl).sendMail({ from: `"${config.mail.fromName}" <${config.mail.fromAddress}>`, to, subject, text });
}

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

const text = (m) => [m.body, ...Object.entries(m.fields || {}).map(([k, v]) => `${k}: ${v}`), m.error ? `Error: ${m.error}` : '', m.action_url ? m.action_url : ''].filter(Boolean).join('\n');

const SENDERS = {
  async email(c, m) { await sendMail(c.to, m.title, text(m), c.smtp_url); },
  async slack(c, m) {
    await post(c.webhook_url, {
      text: m.title,
      blocks: [{ type: 'header', text: { type: 'plain_text', text: m.title } }, { type: 'section', text: { type: 'mrkdwn', text: text(m).slice(0, 2900) } }],
    });
  },
  async discord_webhook(c, m) { await post(c.webhook_url, { embeds: [embed(m)] }); },
  async discord_bot(c, m) { await post(`https://discord.com/api/v10/channels/${c.channel_id}/messages`, { embeds: [embed(m)] }, { authorization: 'Bot ' + c.bot_token }); },
  async telegram(c, m) {
    await post(`https://api.telegram.org/bot${c.bot_token}/sendMessage`, {
      chat_id: c.chat_id, text: `${m.title}\n\n${text(m)}`.slice(0, 4000), ...(c.topic_id ? { message_thread_id: Number(c.topic_id) } : {}),
    });
  },
  async pushover(c, m) { await post('https://api.pushover.net/1/messages.json', { token: c.app_token, user: c.user_key, title: m.title, message: text(m).slice(0, 1000), url: m.action_url, priority: m.event.endsWith('failed') ? 1 : 0 }); },
  async gotify(c, m) { await post(`${c.server_url.replace(/\/$/, '')}/message`, { title: m.title, message: text(m), priority: m.event.endsWith('failed') ? 8 : 4 }, { 'X-Gotify-Key': c.app_token }); },
  async pushplus(c, m) { await post('https://www.pushplus.plus/send', { token: c.token, title: m.title, content: text(m), template: 'txt', channel: c.channel || 'wechat', ...(c.topic ? { topic: c.topic } : {}) }); },
  async ntfy(c, m) {
    const r = await fetch(`${(c.server_url || 'https://ntfy.sh').replace(/\/$/, '')}/${encodeURIComponent(c.topic)}`, {
      method: 'POST', body: text(m),
      headers: { Title: m.title, Priority: m.event.endsWith('failed') ? 'high' : 'default', ...(m.action_url ? { Click: m.action_url } : {}), ...(c.token ? { Authorization: 'Bearer ' + c.token } : {}) },
    });
    if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
  },
  async teams(c, m) {
    await post(c.webhook_url, {
      type: 'message',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
        type: 'AdaptiveCard', version: '1.4', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        body: [{ type: 'TextBlock', size: 'Large', weight: 'Bolder', text: m.title, wrap: true }, { type: 'TextBlock', text: text(m), wrap: true }],
      } }],
    });
  },
  async webhook(c, m) {
    await post(c.url, { event: EVENT_CLASS[m.event] || m.event, title: m.title, body: m.body, fields: m.fields || {}, error: m.error || null, action_url: m.action_url || null, timestamp: new Date().toISOString() },
      c.secret ? { 'X-Webhook-Token': c.secret } : {});
  },
};

function embed(m) {
  return {
    title: m.title, description: m.body, url: m.action_url, color: m.event.endsWith('failed') || m.event === 'files_missing' ? 0xdc2626 : 0x16a34a,
    fields: [...Object.entries(m.fields || {}).map(([name, value]) => ({ name, value: String(value).slice(0, 1000), inline: true })), ...(m.error ? [{ name: 'Error', value: m.error.slice(0, 1000) }] : [])],
    timestamp: new Date().toISOString(),
  };
}

export async function sendTo(channel, message) {
  const fn = SENDERS[channel.type];
  if (!fn) throw new Error('Unknown channel type ' + channel.type);
  await fn({ ...(channel.config || {}), ...(channel.secret || {}) }, message);
}

/** Fan out an event to every enabled channel of the organisation that subscribes to it. */
export async function notify(orgId, event, message) {
  const channels = repo.all('notification_channels', { org_id: orgId, enabled: 1 });
  const m = { event, title: message.title || NOTIFY_EVENTS[event], ...message };
  await Promise.all(channels.filter((c) => (c.events?.length ? c.events : ['backup_failed', 'restore_failed', 'files_missing']).includes(event)).map((c) =>
    sendTo(c, m).catch((e) => console.error(`[notify] ${c.type} "${c.name}" failed: ${e.message}`))));
}
