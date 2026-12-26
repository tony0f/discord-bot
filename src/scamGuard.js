// Scam-message guard: watches a configurable set of channels and deletes the
// classic raid/phishing messages the moment they land (fake "support" bait +
// a discord invite or anonymous x.com/i/ link, posted by throwaway accounts).
// Mee6 misses many of these; this is the server-specific safety net.
//
// Detection is a SCORE over several signals — no single signal deletes:
//   hard signals: discord invite (+3), x.com|twitter.com/i/… link (+3),
//     x.com status from a support-impersonating handle (+3), t.me link (+2),
//     link shortener like t.co/bit.ly (+1), "will auto-delete" claim (+3),
//     support-bait phrases (+2 each, cap 4), raid-style
//     decoration like "– ◆ –" (+2), arrow emoji pointing at a link (+1),
//     message that starts by pinging a user and carries a link (+1)
//   unicode disguises (small-caps, cyrillic lookalikes, fullwidth) are folded
//     to ascii before any phrase/link check; phrase checks additionally fold
//     leet speak ("Supp0rt T£am" → "support team")
//   user context (only when hard signals already scored >= 2): account
//     < 30 days (+1), joined the server < 14 days ago (+1), little to no
//     message history in the server (+2 / +1) — scammers post 1-2 scam
//     messages and nothing else, real users (even new ones) chat.
//   burst: the same >= 30-char message with a link posted by 2+ DIFFERENT
//     users within 15 min is a raid signature — all copies are removed,
//     including the earlier ones already posted.
// Threshold: 5. Exempt always: bots, ADMIN_USER_IDS, Risk Labs role, anyone
// with Manage Messages.
//
// Action (mode "enforce"): delete + 1h timeout + embed in #scam-log + a
// scam_log DB row. Mode "monitor": only the embed ("would delete"), nothing
// touched. Mode "off": nothing. Managed via /scam-admin (channels too).
//
// Message history lives in user_activity (one row per user, counted for
// EVERY guild message, buffered in memory and flushed once a minute).
const { EmbedBuilder, PermissionsBitField, MessageFlags } = require("discord.js");
const db = require("./db");
const {
  SCAM_LOG_CHANNEL_ID,
  AUDIT_LOG_CHANNEL_ID,
  RISK_LABS_ROLE_ID,
  ADMIN_USER_IDS,
  DEFAULT_SETTINGS,
} = require("./config");

const logPrefix = "[Scam Guard]";
const SCORE_THRESHOLD = 5;
const TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
const BURST_WINDOW_MS = 15 * 60 * 1000;

const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i;
// Discord OAuth2 bot-authorization links ("add this app") — scammers post
// them to get their malicious bot authorized (observed Dec 16 raid: bare
// "discordapp.com/oauth2/authorize?client_id=…" without a scheme, which
// URL_RE alone misses). No legit user ever shares one of these in chat.
const OAUTH_RE = /discord(?:app)?\.com\/(?:api\/)?oauth2\/authorize/i;
const X_I_RE = /(?:^|\W)(?:x|twitter)\.com\/i\//i; // /i/ hides the account
// X/Twitter status posted from a handle named like a help desk
// ("x.com/supporttickett/status/…") — the Dec 16 raid variant of the /i/ trick.
const X_FAKE_SUPPORT_RE =
  /(?:^|\W)(?:x|twitter)\.com\/\w*(?:support|ticket|admin|helpdesk)\w*\//i;
const TELEGRAM_RE = /\bt\.me\//i;
// Link shorteners hide the destination; raiders rotate through them.
const SHORTENER_RE =
  /(?:^|\W)(?:t\.co|bit\.ly|bit\.do|tinyurl\.com|tiny\.cc|is\.gd|v\.gd|cutt\.ly|rb\.gy|shorturl\.at|shorturl\.ac|goo\.gl|rebrand\.ly|t\.ly|ow\.ly|buff\.ly|s\.id|shorte\.st|snip\.ly|lnkd\.in|easyurl\.cc|gg\.gg|u\.to|clck\.ru|surl\.li|kutt\.it|dub\.sh|spoo\.me|2no\.co|soo\.gd|zws\.im|tny\.im)\/\S/i;
// Free-hosting platforms where phishing redirect pages live
// ("discord-server-redirect.netlify.app" — Dec 21). Only +1: devs legitimately
// share demos on these, the score system needs more than the host alone.
const FREEHOST_RE =
  /(?:^|\W)[\w-]+\.(?:netlify\.app|vercel\.app|pages\.dev|web\.app|firebaseapp\.com|glitch\.me|repl\.co|surge\.sh|wixsite\.com|weebly\.com|godaddysites\.com|tiiny\.site)\b/i;
// Hosts that contain "discord" but aren't Discord or its ecosystem — classic
// impersonation ("discord-server-redirect.netlify.app", "discordgift.site").
const DISCORD_OK_HOSTS = [
  "discord.com",
  "discord.gg",
  "discordapp.com",
  "discordapp.net",
  "discord.dev",
  "discord.new",
  "discordstatus.com",
  "discord.js.org",
  "discordjs.guide",
  // bare library names and their docs, constantly mentioned in dev channels
  "discord.js",
  "discord.py",
  "readthedocs.io",
];
function hasFakeDiscordHost(s) {
  const hosts = s.match(/(?:[\w-]+\.)+[a-z]{2,}/gi) || [];
  return hosts.some((raw) => {
    const host = raw.toLowerCase();
    if (!host.includes("discord")) return false;
    return !DISCORD_OK_HOSTS.some((ok) => host === ok || host.endsWith("." + ok));
  });
}
// Raw public-IP links ("http://64.40.8.134/discordhelp" — Dec 26): no legit
// chat message links to a bare IP address. Private/loopback ranges are exempt
// because devs paste localhost/LAN addresses in the dev channels.
function hasPublicIpLink(s) {
  for (const m of s.matchAll(/(?<![\d.])((?:\d{1,3}\.){3}\d{1,3})(?::\d+)?\/\S/g)) {
    const octets = m[1].split(".").map(Number);
    if (octets.some((o) => o > 255)) continue; // not an IP (e.g. "2026.12.26.1/…")
    const [a, b] = octets;
    const priv =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254);
    if (!priv) return true;
  }
  return false;
}
// "This message will auto-delete in few seconds" — pure scam signature, no
// legit message ever announces its own deletion.
const AUTODELETE_RE = /auto[\s_.−–—-]*delete|delete[sd]?\s+(?:itself|automatically)/i;
const URL_RE = /(?:https?:\/\/|www\.)\S+/i;
const DECOR_RE = /[-–—=_]\s*[◆✦♦✧★✪]\s*[-–—=_]/;
const ARROW_RE = /[👇👆👉⬇↙⤵]/u;

const BAIT_PHRASES = [
  "share your question",
  "using the option below",
  "option below",
  "open a ticket",
  "support ticket",
  "create a ticket",
  "submit a ticket",
  "raise a ticket",
  "contact support",
  "support team",
  "official support",
  "escalate this issue",
  "live agent",
  "further assistance",
  "talk to uma",
  "dm me",
  "message me",
  "get help below",
  "reach out below",
  "for assistance",
  "will assist you",
  "admin will assist",
  "appropriate thread",
  "move this discussion",
  "walk you through",
  "the crew",
  "go to support",
  "click on the link",
  "click the link",
  "post your question",
  "submit your question",
  "issues below",
  "support system",
];

// Unicode disguises: raiders write key phrases in small-caps letters
// ("ᴛʜɪs ᴍᴇssᴀɢᴇ ᴡɪʟʟ ᴀᴜᴛᴏ-ᴅᴇʟᴇᴛᴇ") or cyrillic lookalikes so plain-ascii
// matchers read right past them. Fold to ascii before any phrase/link check.
const FOLD_MAP = {
  // latin small capitals / phonetic letters
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g",
  "ʜ": "h", "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n",
  "ᴏ": "o", "ᴘ": "p", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v",
  "ᴡ": "w", "ʏ": "y", "ᴢ": "z", "ɡ": "g",
  // cyrillic lookalikes
  "а": "a", "е": "e", "о": "o", "с": "c", "р": "p", "х": "x", "у": "y",
  "ѕ": "s", "і": "i", "ј": "j", "ԁ": "d", "в": "b", "м": "m", "т": "t",
  "н": "h", "к": "k",
};
const FOLD_RE = new RegExp(`[${Object.keys(FOLD_MAP).join("")}]`, "g");

function foldText(s) {
  // NFKC flattens fullwidth/mathematical-alphabet letters; the map handles
  // characters without a compatibility decomposition (small caps, cyrillic).
  return s.normalize("NFKC").toLowerCase().replace(FOLD_RE, (ch) => FOLD_MAP[ch]);
}

// Leet-speak fold, for PHRASE checks only ("Supp0rt T£am", "C0nnect" — the
// Dec 17 variant). Never applied to link checks: a leet domain isn't clickable,
// and digits must stay digits there. 1:1 replacements, so it can only ADD
// matches, never lose one.
const LEET_MAP = {
  "0": "o", "3": "e", "4": "a", "5": "s", "7": "t",
  "@": "a", "$": "s", "£": "e", "€": "e", "¢": "c",
};
const LEET_RE = /[03457@$£€¢]/g;

function leetFold(s) {
  return s.replace(LEET_RE, (ch) => LEET_MAP[ch]);
}

// ---- Runtime config (settings table, cached) -------------------------------

let cfgCache = null;
let cfgCacheAt = 0;

async function getConfig() {
  const now = Date.now();
  if (cfgCache && now - cfgCacheAt < 60 * 1000) return cfgCache;
  let s = DEFAULT_SETTINGS;
  if (db.isEnabled()) {
    try {
      s = await db.getSettings();
    } catch (err) {
      console.error(`${logPrefix} settings read failed:`, err.message);
    }
  }
  cfgCache = {
    mode: s.scam_mode || "enforce",
    channels: String(s.scam_channels || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  };
  cfgCacheAt = now;
  return cfgCache;
}

function bustConfigCache() {
  cfgCache = null;
}

// ---- Per-user message-count tracking ---------------------------------------
// Buffered in memory, flushed to user_activity once a minute so busy channels
// don't cost one DB write per message.

const activityBuffer = new Map(); // userId -> messages since last flush
let flushTimer = null;

function trackActivity(userId) {
  activityBuffer.set(userId, (activityBuffer.get(userId) || 0) + 1);
  if (!flushTimer) {
    flushTimer = setInterval(() => {
      flushActivity().catch((err) =>
        console.error(`${logPrefix} activity flush failed:`, err.message),
      );
    }, 60 * 1000);
  }
}

async function flushActivity() {
  if (!db.isEnabled() || activityBuffer.size === 0) return;
  const entries = [...activityBuffer.entries()];
  activityBuffer.clear();
  for (const [userId, n] of entries) {
    await db
      .query(
        `INSERT INTO user_activity (user_id, messages) VALUES ($1, $2)
         ON CONFLICT (user_id)
         DO UPDATE SET messages = user_activity.messages + $2, last_seen = now()`,
        [userId, n],
      )
      .catch((err) => console.error(`${logPrefix} activity upsert failed:`, err.message));
  }
}

// Total known messages for the user (DB + unflushed buffer, which already
// includes the message being evaluated). null = unknown (DB down/disabled).
async function getActivityCount(userId) {
  if (!db.isEnabled()) return null;
  try {
    const res = await db.query(`SELECT messages FROM user_activity WHERE user_id = $1`, [
      userId,
    ]);
    return (res.rows[0]?.messages || 0) + (activityBuffer.get(userId) || 0);
  } catch {
    return null;
  }
}

// ---- Content scoring -------------------------------------------------------

function evaluate(content) {
  const text = String(content || "");
  const lower = foldText(text.toLowerCase());
  const reasons = [];
  let score = 0;

  // Raiders split links across quoted lines and swap in lookalike dots
  // ("rdapp。com/invite\…") to beat URL regexes — collapse whitespace,
  // markdown/quote characters and dot homoglyphs, and check both forms.
  const collapsed = lower
    .replace(/[\s>*_`|]+/g, "")
    .replace(/[。．｡]/g, ".")
    .replace(/\\/g, "/");
  let hasUrl = URL_RE.test(text) || /https?:\/\//.test(collapsed);
  // Phrase checks run on the leet-folded form ("Supp0rt T£am" → "support team").
  const phraseForm = leetFold(lower);

  if (INVITE_RE.test(text)) {
    score += 3;
    hasUrl = true; // invites are pasted scheme-less ("discord.gg/x"), invisible to URL_RE
    reasons.push("Discord invite link");
  } else if (INVITE_RE.test(collapsed)) {
    score += 4; // obfuscation is itself a tell — no legit reason to split a link
    hasUrl = true;
    reasons.push("split/obfuscated Discord invite link");
  }
  if (OAUTH_RE.test(text)) {
    score += 4;
    hasUrl = true; // often pasted without a scheme, invisible to URL_RE
    reasons.push("Discord bot-authorization (OAuth2) link");
  } else if (OAUTH_RE.test(collapsed)) {
    score += 4;
    hasUrl = true;
    reasons.push("split/obfuscated Discord bot-authorization link");
  }
  if (X_I_RE.test(text)) {
    score += 3;
    hasUrl = true;
    reasons.push("anonymous x.com/i/… link (hides the account)");
  } else if (X_I_RE.test(collapsed)) {
    score += 4;
    hasUrl = true;
    reasons.push("split/obfuscated x.com/i/… link");
  }
  if (TELEGRAM_RE.test(text)) {
    score += 2;
    hasUrl = true;
    reasons.push("Telegram link");
  } else if (TELEGRAM_RE.test(collapsed)) {
    score += 3;
    hasUrl = true;
    reasons.push("split/obfuscated Telegram link");
  }
  if (X_FAKE_SUPPORT_RE.test(lower) || X_FAKE_SUPPORT_RE.test(collapsed)) {
    score += 3;
    hasUrl = true;
    reasons.push("X/Twitter link from a support-impersonating account");
  }
  if (SHORTENER_RE.test(lower) || SHORTENER_RE.test(collapsed)) {
    score += 1;
    hasUrl = true;
    reasons.push("link-shortener URL (hides the destination)");
  }
  // NOT checked on the collapsed form: removing whitespace glues ordinary
  // words onto hostnames ("use discord.js v14" -> "usediscord.jsv14") and
  // fabricates impostor hosts out of innocent sentences.
  if (hasFakeDiscordHost(lower)) {
    score += 3;
    hasUrl = true;
    reasons.push('host contains "discord" but is not Discord (impersonation domain)');
  }
  if (FREEHOST_RE.test(lower) || FREEHOST_RE.test(collapsed)) {
    score += 1;
    hasUrl = true;
    reasons.push("free-hosting page (netlify/vercel/…)");
  }
  if (hasPublicIpLink(lower) || hasPublicIpLink(collapsed)) {
    score += 3;
    hasUrl = true;
    reasons.push("link to a raw IP address (no domain — phishing host)");
  }
  if (AUTODELETE_RE.test(phraseForm) || AUTODELETE_RE.test(collapsed)) {
    score += 3;
    reasons.push('"this message will auto-delete" (scam signature)');
  }
  const baits = BAIT_PHRASES.filter((p) => phraseForm.includes(p));
  if (baits.length > 0) {
    score += Math.min(baits.length * 2, 4);
    reasons.push(`support-bait phrasing ("${baits.slice(0, 2).join('", "')}")`);
  }
  if (DECOR_RE.test(text)) {
    score += 2;
    reasons.push("raid-style decoration (– ◆ –)");
  }
  if (hasUrl && ARROW_RE.test(text)) {
    score += 1;
    reasons.push("arrow emoji pointing at a link");
  }
  if (hasUrl && /^<@!?\d+>/.test(text.trim())) {
    score += 1;
    reasons.push("starts by pinging a user, carries a link");
  }
  return { score, reasons, hasUrl };
}

// ---- Duplicate-burst detection ---------------------------------------------
// Raid bots post the exact same message from several throwaway accounts.
// Returns the EARLIER copies (other users, last 15 min) when this message is
// part of such a burst, so they can be cleaned up too.

const recentMessages = new Map(); // normalized content -> [{userId, channelId, messageId, ts}]

// Accounts with a recent detection: scammers post in pairs (the link message,
// then an "open a ticket" ping seconds later — sometimes before the timeout
// lands), so a fresh offender's next suspicious message gets +3.
const OFFENDER_WINDOW_MS = 10 * 60 * 1000;
const recentOffenders = new Map(); // userId -> ts of last detection

function burstCheck(message, hasUrl) {
  const norm = String(message.content || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!hasUrl || norm.length < 30) return null;
  const now = Date.now();
  for (const [key, entries] of recentMessages) {
    const kept = entries.filter((e) => now - e.ts < BURST_WINDOW_MS);
    if (kept.length === 0) recentMessages.delete(key);
    else recentMessages.set(key, kept);
  }
  const entries = recentMessages.get(norm) || [];
  const priorByOthers = entries.filter((e) => e.userId !== message.author.id);
  entries.push({
    userId: message.author.id,
    channelId: message.channelId,
    messageId: message.id,
    ts: now,
  });
  recentMessages.set(norm, entries);
  return priorByOthers.length > 0 ? priorByOthers : null;
}

// ---- Actions ---------------------------------------------------------------

function truncate(text, max) {
  const t = String(text || "");
  return t.length <= max ? t : t.slice(0, max - 1) + "…";
}

async function logToDb(row) {
  if (!db.isEnabled()) return;
  await db
    .query(
      `INSERT INTO scam_log (user_id, username, channel_id, message_id, content, reasons, score, action)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      row,
    )
    .catch((err) => console.error(`${logPrefix} scam_log insert failed:`, err.message));
}

async function postLogEmbed(client, { message, score, reasons, action }) {
  try {
    const channel = await client.channels.fetch(SCAM_LOG_CHANNEL_ID);
    const embed = new EmbedBuilder()
      .setColor(action === "monitor" ? 0xfaa61a : 0xed4245)
      .setTitle(action === "monitor" ? "👀 Scam detected (monitor mode — not deleted)" : "🛡️ Scam message deleted")
      .setDescription(
        "```\n" + truncate(String(message.content || "").replace(/`/g, "'"), 1000) + "\n```",
      )
      .addFields(
        {
          name: "User",
          value: `<@${message.author.id}> (\`${message.author.tag}\` · ${message.author.id})`,
          inline: false,
        },
        { name: "Channel", value: `<#${message.channelId}>`, inline: true },
        { name: "Score", value: `${score} (threshold ${SCORE_THRESHOLD})`, inline: true },
        { name: "Why", value: truncate(reasons.map((r) => `• ${r}`).join("\n"), 1024), inline: false },
        {
          name: "Action",
          value: action === "monitor" ? "None (monitor mode)" : action,
          inline: false,
        },
      )
      .setTimestamp(new Date());
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error(`${logPrefix} couldn't post to scam-log:`, err.message);
  }
}

// Public warning posted in the channel where a scam was removed, so whoever
// was reading the chat right then knows what just happened. One per channel
// per 10 min (a raid burst triggers it once), auto-deleted after 30 min.
const WARNING_COOLDOWN_MS = 10 * 60 * 1000;
const WARNING_TTL_MS = 30 * 60 * 1000;
const lastWarningAt = new Map(); // channelId -> ts

const SCAM_WARNING_TEXT = [
  "🚨 **SCAM ALERT — message removed** 🚨",
  'Scammers impersonate "support" and post fake links here. Protect yourself:',
  "• The UMA/Risk Labs team **never DMs first**.",
  "• **No tickets or support exist outside this server's official channels.**",
  "• Never connect your wallet from a link in chat.",
  "Stay safe. If a message looks like support bait — it's a scam. Don't click, just report it.",
].join("\n");

async function postChannelWarning(message) {
  const now = Date.now();
  if (now - (lastWarningAt.get(message.channelId) || 0) < WARNING_COOLDOWN_MS) return;
  lastWarningAt.set(message.channelId, now);
  try {
    const warning = await message.channel.send(SCAM_WARNING_TEXT);
    setTimeout(() => warning.delete().catch(() => {}), WARNING_TTL_MS);
  } catch (err) {
    console.error(`${logPrefix} couldn't post the channel warning:`, err.message);
  }
}

// Delete + timeout one message's author. Returns a short action description.
async function enforceOn(message, reasonText) {
  const actions = [];
  try {
    await message.delete();
    actions.push("deleted");
  } catch (err) {
    actions.push(`delete FAILED (${err.message})`);
  }
  try {
    const member =
      message.member || (await message.guild.members.fetch(message.author.id));
    // moderatable = bot has Timeout Members AND its highest role sits above
    // the target's — diagnose which one is missing instead of a bare
    // "Missing Permissions".
    if (!member.moderatable) {
      const me = message.guild.members.me;
      const hasPerm = me?.permissions?.has(PermissionsBitField.Flags.ModerateMembers);
      actions.push(
        !hasPerm
          ? "timeout SKIPPED — the bot's role lacks Timeout Members at server level"
          : `timeout SKIPPED — role hierarchy: the bot's top role "${me.roles.highest.name}" is not above the user's "${member.roles.highest.name}" (drag the bot's role higher)`,
      );
    } else {
      await member.timeout(TIMEOUT_MS, `Scam auto-detection: ${truncate(reasonText, 400)}`);
      actions.push("1h timeout");
    }
  } catch (err) {
    actions.push(`timeout FAILED (${err.message})`);
  }
  return actions.join(" + ");
}

// ---- Main listener ---------------------------------------------------------

async function handleMessage(client, message) {
  if (!message.guild || message.author?.bot || message.system) return;

  // Count every human guild message — the activity signal needs the full
  // picture, not just the monitored channels.
  trackActivity(message.author.id);

  const cfg = await getConfig();
  if (cfg.mode === "off") return;
  const parentId = message.channel?.parentId || null;
  if (!cfg.channels.includes(message.channelId) && !(parentId && cfg.channels.includes(parentId)))
    return;

  // Hard exemptions: staff and anyone who can moderate.
  if (ADMIN_USER_IDS.includes(message.author.id)) return;
  const member = message.member;
  if (member?.permissions?.has(PermissionsBitField.Flags.ManageMessages)) return;
  if (member?.roles?.cache?.has(RISK_LABS_ROLE_ID)) return;

  const { score, reasons, hasUrl } = evaluate(message.content);
  let total = score;

  const priorCopies = burstCheck(message, hasUrl);
  if (priorCopies && score >= 2) {
    total = Math.max(total + 3, SCORE_THRESHOLD);
    reasons.push(`identical message posted by ${priorCopies.length + 1} different accounts`);
  }

  // User context only sharpens an already-suspicious message, and only when
  // it carries a link — a scam without its payload link harms nobody, and
  // this keeps a link-less newcomer question from ever reaching the threshold.
  if (score >= 2 && hasUrl && total < SCORE_THRESHOLD + 2) {
    const accountAge = Date.now() - message.author.createdTimestamp;
    if (accountAge < 30 * 24 * 60 * 60 * 1000) {
      total += 1;
      reasons.push("account younger than 30 days");
    }
    if (member?.joinedTimestamp && Date.now() - member.joinedTimestamp < 14 * 24 * 60 * 60 * 1000) {
      total += 1;
      reasons.push("joined the server less than 14 days ago");
    }
    // History counting starts when this feature ships, so an old quiet member
    // would also show 0 — only trust the signal for recent joiners (scammers
    // always are; member.joinedTimestamp survives tracking gaps).
    const recentJoiner =
      member?.joinedTimestamp && Date.now() - member.joinedTimestamp < 90 * 24 * 60 * 60 * 1000;
    const count = recentJoiner ? await getActivityCount(message.author.id) : null;
    if (count !== null && count <= 3) {
      total += 2;
      reasons.push(`almost no message history here (${count} known message${count === 1 ? "" : "s"})`);
    } else if (count !== null && count <= 10) {
      total += 1;
      reasons.push(`little message history here (${count} known messages)`);
    }
  }

  const flaggedAt = recentOffenders.get(message.author.id);
  if (flaggedAt && Date.now() - flaggedAt > OFFENDER_WINDOW_MS)
    recentOffenders.delete(message.author.id);
  else if (flaggedAt && score >= 2) {
    total += 3;
    reasons.push("this account was already flagged for scam minutes ago");
  }

  if (total < SCORE_THRESHOLD) return;
  recentOffenders.set(message.author.id, Date.now());

  const reasonText = reasons.join("; ");
  console.log(
    `${logPrefix} ${cfg.mode === "enforce" ? "removing" : "flagging"} message from ${message.author.tag} in #${message.channel?.name} (score ${total}): ${reasonText}`,
  );

  let action = "monitor";
  if (cfg.mode === "enforce") {
    action = await enforceOn(message, reasonText);
    await postChannelWarning(message);
  }
  await postLogEmbed(client, { message, score: total, reasons, action });
  await logToDb([
    message.author.id,
    message.author.tag,
    message.channelId,
    message.id,
    truncate(message.content, 2000),
    truncate(reasonText, 1000),
    total,
    action,
  ]);

  // Burst cleanup: also remove the earlier copies posted by other accounts
  // (they slipped through because they were first).
  if (cfg.mode === "enforce" && priorCopies) {
    for (const copy of priorCopies) {
      try {
        const ch = await client.channels.fetch(copy.channelId);
        const msg = await ch.messages.fetch(copy.messageId);
        const copyAction = await enforceOn(msg, `${reasonText} (earlier copy of the same burst)`);
        await postChannelWarning(msg); // no-op if this channel was warned < 10 min ago
        await postLogEmbed(client, {
          message: msg,
          score: total,
          reasons: [...reasons, "earlier copy of the same burst"],
          action: copyAction,
        });
        await logToDb([
          msg.author.id,
          msg.author.tag,
          msg.channelId,
          msg.id,
          truncate(msg.content, 2000),
          "earlier copy of the same burst",
          total,
          copyAction,
        ]);
      } catch {} // already deleted or inaccessible — fine
    }
  }
}

// ---- Audit-log forensics -----------------------------------------------------
// MEE6's #audit-log records EVERY deleted message server-wide (self-deletes,
// mod deletes, other bots). Each watcher cycle re-scores those deletions with
// the same rules as the live guard, to catch scams it never saw — channel not
// monitored, bot offline during a deploy, or someone deleted the message first.
//   total >= threshold  -> "missed scam" report in #scam-log + 1h timeout
//                          (enforce mode) + scam_log row + author marked as a
//                          repeat offender (their next live message gets +3)
//   2..4 with a link    -> gray "near miss" review note in #scam-log, no
//                          action — the feed for adding new patterns
//   anything else       -> silence (real users delete messages all the time)
// Progress pointer: settings key audit_scan_last_id (initialized to "now" on
// first run — no history storm). scam_log rows double as per-message dedupe,
// so detections the live guard already handled are never re-reported.

const AUDIT_HEADER_RE = /^\*\*🗑 Message sent by <@!?(\d+)> deleted in <#(\d+)>\*\*\n?/;

async function wasAlreadyLogged(messageId) {
  if (!db.isEnabled() || !messageId) return false;
  try {
    const res = await db.query(`SELECT 1 FROM scam_log WHERE message_id = $1`, [messageId]);
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

// Timeout without a Message object (the message is already deleted).
async function applyTimeout(guild, userId, reasonText) {
  let member = null;
  try {
    member = await guild.members.fetch(userId);
  } catch {
    return "timeout impossible — the user already left or was banned";
  }
  try {
    if (!member.moderatable) return "timeout SKIPPED (permissions/role hierarchy)";
    await member.timeout(TIMEOUT_MS, `Scam auto-detection (audit-log): ${truncate(reasonText, 380)}`);
    return "1h timeout";
  } catch (err) {
    return `timeout FAILED (${err.message})`;
  }
}

async function isChannelMonitored(client, cfg, channelId) {
  if (cfg.channels.includes(channelId)) return true;
  const ch = await client.channels.fetch(channelId).catch(() => null);
  return Boolean(ch?.parentId && cfg.channels.includes(ch.parentId));
}

async function postAuditEmbed(client, kind, data) {
  try {
    const channel = await client.channels.fetch(SCAM_LOG_CHANNEL_ID);
    const near = kind === "near";
    const embed = new EmbedBuilder()
      .setColor(near ? 0x95a5a6 : 0xed4245)
      .setTitle(near ? "🔎 Near miss (audit-log review)" : "🕵️ Missed scam — caught via audit-log")
      .setDescription("```\n" + truncate(String(data.content).replace(/`/g, "'"), 1000) + "\n```")
      .addFields(
        {
          name: "User",
          value: `<@${data.userId}> (\`${data.username}\` · ${data.userId})`,
          inline: false,
        },
        { name: "Channel", value: `<#${data.channelId}>`, inline: true },
        { name: "Score", value: `${data.score} (threshold ${SCORE_THRESHOLD})`, inline: true },
        {
          name: "Why",
          value: truncate(data.reasons.map((r) => `• ${r}`).join("\n") || "*none*", 1024),
          inline: false,
        },
        { name: near ? "Review" : "Why the guard missed it", value: data.cause, inline: false },
        { name: "Action", value: data.action, inline: false },
      )
      .setFooter({ text: `Original message ID: ${data.origMessageId || "unknown"}` })
      .setTimestamp(new Date());
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error(`${logPrefix} couldn't post the audit report:`, err.message);
  }
}

// One MEE6 deletion embed -> parse, exempt, score (same pipeline as the live
// guard, including user-context bonuses), then report/act.
async function processAuditEntry(client, guild, cfg, embed) {
  const desc = embed?.description || "";
  const header = desc.match(AUDIT_HEADER_RE);
  if (!header) return; // role change, ban, uncached deletion, etc.
  const [, userId, channelId] = header;
  if (channelId === SCAM_LOG_CHANNEL_ID || channelId === AUDIT_LOG_CHANNEL_ID) return;
  const content = desc.slice(header[0].length).trim();
  if (!content) return;
  const origMessageId = embed.footer?.text?.match(/Message ID:\s*(\d+)/)?.[1] || null;
  if (await wasAlreadyLogged(origMessageId)) return; // live guard already handled it

  // A deleted account can't be fetched — that's no reason to skip: scammers
  // delete their accounts (or get them terminated) right after the raid.
  const user = await client.users.fetch(userId).catch(() => null);
  if (user?.bot) return;
  if (ADMIN_USER_IDS.includes(userId)) return;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member?.permissions?.has(PermissionsBitField.Flags.ManageMessages)) return;
  if (member?.roles?.cache?.has(RISK_LABS_ROLE_ID)) return;

  const { score, reasons, hasUrl } = evaluate(content);
  const username = user?.username || "unknown (account deleted)";
  let total = score;
  if (score >= 2 && hasUrl) {
    if (user && Date.now() - user.createdTimestamp < 30 * 24 * 60 * 60 * 1000) {
      total += 1;
      reasons.push("account younger than 30 days");
    }
    if (member?.joinedTimestamp && Date.now() - member.joinedTimestamp < 14 * 24 * 60 * 60 * 1000) {
      total += 1;
      reasons.push("joined the server less than 14 days ago");
    }
    if (!user) {
      total += 2;
      reasons.push("the account no longer exists (deleted/terminated)");
    } else if (!member) {
      total += 1;
      reasons.push("already left the server or was banned");
    }
    const recentJoiner =
      member?.joinedTimestamp && Date.now() - member.joinedTimestamp < 90 * 24 * 60 * 60 * 1000;
    const count = recentJoiner ? await getActivityCount(userId) : null;
    if (count !== null && count <= 3) {
      total += 2;
      reasons.push(`almost no message history here (${count} known message${count === 1 ? "" : "s"})`);
    } else if (count !== null && count <= 10) {
      total += 1;
      reasons.push(`little message history here (${count} known messages)`);
    }
  }

  if (total >= SCORE_THRESHOLD) {
    recentOffenders.set(userId, Date.now());
    const monitored = await isChannelMonitored(client, cfg, channelId);
    const cause = monitored
      ? "The channel IS monitored — the bot was probably offline (deploy/restart), or someone else deleted the message first."
      : "That channel is NOT in the monitored list — use `/scam-admin add_channel` (or `add_id`) to cover it.";
    const reasonText = reasons.join("; ");
    const action =
      cfg.mode === "enforce"
        ? `${await applyTimeout(guild, userId, reasonText)} · marked as repeat offender (+3 on their next message)`
        : "None (monitor mode) · marked as repeat offender";
    await postAuditEmbed(client, "miss", {
      userId,
      username,
      channelId,
      origMessageId,
      content,
      score: total,
      reasons,
      cause,
      action,
    });
    await logToDb([
      userId,
      user?.tag || username,
      channelId,
      origMessageId,
      truncate(content, 2000),
      truncate(reasonText, 1000),
      total,
      `audit-log: ${action}`,
    ]);
    console.log(`${logPrefix} audit-log miss by ${username} in ${channelId} (score ${total})`);
  } else if (total >= 2 && hasUrl) {
    await postAuditEmbed(client, "near", {
      userId,
      username,
      channelId,
      origMessageId,
      content,
      score: total,
      reasons,
      cause:
        "Below the deletion threshold. If this is a scam, its pattern should be added to the rules; if it's a real user, nothing to do.",
      action: "None",
    });
  }
}

// Watcher-cycle entry point: process everything MEE6 logged since the pointer.
async function processAuditLog(client) {
  if (!db.isEnabled()) return;
  const cfg = await getConfig();
  if (cfg.mode === "off") return;
  const channel = await client.channels.fetch(AUDIT_LOG_CHANNEL_ID).catch(() => null);
  if (!channel) return; // no access to #audit-log — feature simply off

  const settings = await db.getSettings().catch(() => ({}));
  let lastId = settings.audit_scan_last_id;
  if (!lastId) {
    // First run: start from "now" — don't storm months of old history.
    const latest = await channel.messages.fetch({ limit: 1 }).catch(() => null);
    await db.setSetting("audit_scan_last_id", latest?.first()?.id || channel.id);
    return;
  }

  // `after` pagination walks forward in time, oldest first.
  const batch = await channel.messages.fetch({ after: lastId, limit: 50 }).catch(() => null);
  if (!batch || batch.size === 0) return;
  const ordered = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  for (const msg of ordered) {
    if (msg.author?.bot && msg.guild) {
      for (const embed of msg.embeds || []) {
        try {
          await processAuditEntry(client, msg.guild, cfg, embed);
        } catch (err) {
          console.error(`${logPrefix} audit entry failed:`, err.message);
        }
      }
    }
    lastId = msg.id;
  }
  await db.setSetting("audit_scan_last_id", lastId);
}

// ---- /scam-admin -----------------------------------------------------------

function hasAccess(member) {
  return (
    ADMIN_USER_IDS.includes(member.id) ||
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.roles.cache.has(RISK_LABS_ROLE_ID)
  );
}

async function handleAdmin(interaction) {
  if (!hasAccess(interaction.member)) {
    return interaction.reply({
      content: "⛔ This command requires Administrator permissions or the Risk Labs role.",
      flags: MessageFlags.Ephemeral,
    });
  }
  const sub = interaction.options.getSubcommand();

  if (sub === "view") {
    const cfg = await getConfig();
    const channels = cfg.channels.length
      ? cfg.channels.map((id) => `<#${id}>`).join(", ")
      : "*none*";
    return interaction.reply({
      content:
        `**Scam guard**\n` +
        `- Mode: **${cfg.mode}**\n` +
        `- Monitored channels: ${channels}\n` +
        `- Log channel: <#${SCAM_LOG_CHANNEL_ID}>\n` +
        `- Action: delete + 1h timeout (threshold ${SCORE_THRESHOLD})`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (sub === "test") {
    const text = interaction.options.getString("text");
    const { score, reasons } = evaluate(text);
    const verdict =
      score >= SCORE_THRESHOLD
        ? `🛡️ **Would be deleted** (score ${score} ≥ ${SCORE_THRESHOLD})`
        : score >= 2
          ? `⚠️ Suspicious but below the threshold (score ${score} < ${SCORE_THRESHOLD}) — user-context bonuses (new account, no history) could push it over`
          : `✅ Clean (score ${score})`;
    return interaction.reply({
      content:
        `${verdict}\n` +
        (reasons.length ? reasons.map((r) => `• ${r}`).join("\n") : "*no signals matched*"),
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!db.isEnabled()) {
    return interaction.reply({
      content: "⚠️ Settings can't be changed: the database is not configured.",
      flags: MessageFlags.Ephemeral,
    });
  }

  if (sub === "mode") {
    const mode = interaction.options.getString("mode");
    await db.setSetting("scam_mode", mode);
    bustConfigCache();
    return interaction.reply({
      content: `✅ Scam guard mode set to **${mode}**.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (["add_channel", "remove_channel", "add_id", "remove_id"].includes(sub)) {
    const adding = sub.startsWith("add");
    let channelId;
    if (sub.endsWith("_id")) {
      // Accept a discord.com/channels/<guild>/<channel>[/<message>] link or a
      // bare ID — for forums/threads the native channel picker won't list.
      const raw = interaction.options.getString("channel") || "";
      const m = raw.match(/channels\/\d+\/(\d+)/) || raw.match(/^\s*(\d{17,21})\s*$/);
      if (!m) {
        return interaction.reply({
          content: "⚠️ I couldn't find a channel ID in that. Paste a `discord.com/channels/…` link or the raw channel ID.",
          flags: MessageFlags.Ephemeral,
        });
      }
      channelId = m[1];
      if (adding) {
        const ch = await interaction.client.channels.fetch(channelId).catch(() => null);
        if (!ch) {
          return interaction.reply({
            content: `⚠️ I can't see any channel with ID \`${channelId}\` — check the link, or make sure the bot has access to it.`,
            flags: MessageFlags.Ephemeral,
          });
        }
      }
    } else {
      channelId = interaction.options.getChannel("channel").id;
    }
    const cfg = await getConfig();
    let channels = cfg.channels;
    if (adding) {
      if (!channels.includes(channelId)) channels = [...channels, channelId];
    } else {
      channels = channels.filter((id) => id !== channelId);
    }
    await db.setSetting("scam_channels", channels.join(","));
    bustConfigCache();
    return interaction.reply({
      content:
        `✅ ${adding ? "Now monitoring" : "Stopped monitoring"} <#${channelId}>.\n` +
        `Monitored: ${channels.length ? channels.map((id) => `<#${id}>`).join(", ") : "*none*"}`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

module.exports = { handleMessage, handleAdmin, evaluate, flushActivity, processAuditLog };
