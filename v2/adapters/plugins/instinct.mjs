// Tyler Tower v2 — Instinct via WhatsApp Web Adapter Plugin (Thin Plugin)
// Uses Playwright persistent browser session on https://web.whatsapp.com:
// 1. Verifies WhatsApp Web is logged in (no QR prompt)
// 2. Searches for the "Instinct" chat and opens it
// 3. Sends the task prompt (Shift+Enter for newlines, Enter to send)
// 4. Waits, and if Instinct is still working / hasn't finished, asks for progress
//    and how many more minutes to wait, parses ETA if provided, and waits for reply
// 5. Returns the collected response back to Tyler Tower AdapterCore
import { appendLog, getSetting, nowIso } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const DEFAULT_INSTINCT_CONFIG = {
  url: 'https://web.whatsapp.com',
  chatName: 'Instinct',
  headless: false, // WhatsApp Web is most reliable in a normal Chrome window; configurable
  timeoutMs: 600000, // 10 min overall ceiling per task
  initialWaitMs: 120000, // Wait 2 min before sending a progress check
  progressCheckIntervalMs: 120000, // Wait 2 min between progress follow-ups
  maxProgressChecks: 3,
  stableMs: 2500, // Wait 2.5s after last incoming bubble to catch multi-message replies
  pollIntervalMs: 1500,
  progressPrompt: 'Quick check: what is the progress so far, and how many more minutes do I need to wait?',
  qrSelector: 'canvas[aria-label*="Scan" i], [data-testid="qrcode"], div:has-text("Steps to log in")',
  chatListSelector: '#pane-side, [data-testid="chat-list"]',
  searchBoxSelector: 'div[contenteditable="true"][data-tab="3"], [aria-label="Search input textbox"], [title="Search input textbox"]',
  chatItemSelector: '#pane-side span[title], #pane-side [role="listitem"]',
  headerTitleSelector: '#main header span[title], #main header',
  inputSelector: '#main footer div[contenteditable="true"][data-tab="10"], #main footer div[contenteditable="true"]',
  sendSelector: '#main footer button[aria-label="Send"], #main footer span[data-icon="send"]',
  incomingSelector: '#main div.message-in',
  rateLimitRegex: '(rate limit|too many requests|quota exceeded|limit reached|try again later)',
};

const WORKING_ACK_REGEX = /^(ok|okay|sure|got it|on it|working|checking|processing|hold on|one moment|wait|please wait|give me \d+|starting|looking into)/i;

export function parseWaitMinutesHint(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\b/i);
  if (!m) return null;
  const mins = Number(m[1]);
  return Number.isFinite(mins) && mins > 0 ? Math.min(mins, 15) : null;
}

export function isInterimAck(text) {
  const clean = String(text || '').trim();
  if (!clean) return true;
  if (clean.length < 140 && WORKING_ACK_REGEX.test(clean)) return true;
  if (clean.length < 180 && /\b(working on|still working|few minutes|wait \d+|eta|in progress)\b/i.test(clean)) {
    return true;
  }
  return false;
}

export function getInstinctConfig(db, cfg = {}) {
  const fromDb = db ? getSetting(db, 'instinct_config', {}) : {};
  const fromCfg = cfg?.instinct || {};
  const url = process.env.INSTINCT_URL || fromDb.url || fromCfg.url || DEFAULT_INSTINCT_CONFIG.url;
  const chatName = process.env.INSTINCT_CHAT_NAME || fromDb.chatName || fromCfg.chatName || DEFAULT_INSTINCT_CONFIG.chatName;
  const headless = process.env.INSTINCT_HEADLESS !== undefined
    ? process.env.INSTINCT_HEADLESS !== '0' && process.env.INSTINCT_HEADLESS !== 'false'
    : (fromDb.headless ?? fromCfg.headless ?? DEFAULT_INSTINCT_CONFIG.headless);

  return {
    ...DEFAULT_INSTINCT_CONFIG,
    ...fromCfg,
    ...fromDb,
    url: String(url || DEFAULT_INSTINCT_CONFIG.url).trim(),
    chatName: String(chatName || DEFAULT_INSTINCT_CONFIG.chatName).trim(),
    headless: Boolean(headless),
  };
}

async function sendWhatsAppMessage(page, inputLocator, sendSelector, text) {
  await inputLocator.click();
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) {
      await page.keyboard.insertText(lines[i]);
    }
    if (i < lines.length - 1) {
      await page.keyboard.press('Shift+Enter');
    }
  }
  const sendBtn = page.locator(sendSelector).first();
  const canClick = await sendBtn.isVisible().catch(() => false);
  if (canClick) {
    await sendBtn.click();
  } else {
    await page.keyboard.press('Enter');
  }
}

async function readIncomingMessages(page, incomingSelector) {
  return page.locator(incomingSelector).evaluateAll((els) =>
    els.map((el) => {
      const textEl = el.querySelector('.copyable-text .selectable-text, .selectable-text, span[dir="ltr"], span[dir="auto"]') || el;
      return (textEl.innerText || el.innerText || '').trim();
    }).filter(Boolean)
  ).catch(() => []);
}

async function openChatBySearch(page, icfg) {
  // If already in the target chat, reuse it directly
  const currentHeader = await page.locator(icfg.headerTitleSelector).first().innerText().catch(() => '');
  const inputVisible = await page.locator(icfg.inputSelector).first().isVisible().catch(() => false);
  if (inputVisible && currentHeader.toLowerCase().includes(icfg.chatName.toLowerCase())) {
    return;
  }

  const searchBox = page.locator(icfg.searchBoxSelector).first();
  await searchBox.waitFor({ state: 'visible', timeout: 30000 });
  await searchBox.click();
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.insertText(icfg.chatName);
  await page.waitForTimeout(800);

  // Try exact title match first, then substring match in #pane-side
  const exactChat = page.locator(`#pane-side span[title="${icfg.chatName}"]`).first();
  if (await exactChat.isVisible().catch(() => false)) {
    await exactChat.click();
  } else {
    const fuzzyChat = page.locator('#pane-side [role="listitem"], #pane-side span[title]')
      .filter({ hasText: new RegExp(icfg.chatName, 'i') })
      .first();
    await fuzzyChat.waitFor({ state: 'visible', timeout: 15000 });
    await fuzzyChat.click();
  }

  await page.locator(icfg.inputSelector).first().waitFor({ state: 'visible', timeout: 15000 });
}

export const instinctPlugin = {
  id: 'instinct',
  service: 'Instinct (WhatsApp Web)',
  mode: 'browser',
  strengths: ['general', 'planning', 'research', 'writing', 'ops', 'strategy'],

  async healthCheck({ db, cfg }) {
    const icfg = getInstinctConfig(db, cfg);
    return {
      ok: Boolean(icfg.url && icfg.chatName),
      health: icfg.url ? 'healthy' : 'unconfigured',
      url: icfg.url,
      chatName: icfg.chatName,
    };
  },

  async sendPrompt({ prompt, task, db, cfg, browserManager }) {
    const icfg = getInstinctConfig(db, cfg);
    if (!browserManager) {
      throw new AdapterError('BrowserSessionManager is required for Instinct WhatsApp Web adapter', {
        code: 'UNCONFIGURED',
      });
    }

    const page = await browserManager.getPage('instinct', { headless: icfg.headless });
    page.setDefaultTimeout(Math.min(60000, icfg.timeoutMs));

    try {
      const currentUrl = page.url();
      if (!currentUrl || !currentUrl.startsWith(icfg.url)) {
        await page.goto(icfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      }

      // Wait for either logged-in chat list OR QR login prompt
      await Promise.race([
        page.locator(icfg.chatListSelector).first().waitFor({ state: 'visible', timeout: 30000 }),
        page.locator(icfg.qrSelector).first().waitFor({ state: 'visible', timeout: 30000 }),
      ]).catch(() => {});

      const hasChatList = await page.locator(icfg.chatListSelector).first().isVisible().catch(() => false);
      const hasQr = await page.locator(icfg.qrSelector).first().isVisible().catch(() => false);
      if (!hasChatList && hasQr) {
        throw new AdapterError('WhatsApp Web is not signed in — run `node v2/adapter-cli.mjs login instinct` and scan the QR code', {
          code: 'AUTH_REQUIRED',
        });
      }
      if (!hasChatList) {
        throw new AdapterError('WhatsApp Web chat list did not load', {
          code: 'NETWORK',
          retriable: true,
        });
      }

      // 1. Search and open the "Instinct" chat
      await openChatBySearch(page, icfg);

      const input = page.locator(icfg.inputSelector).first();
      const baselineMsgs = await readIncomingMessages(page, icfg.incomingSelector);
      const baselineCount = baselineMsgs.length;

      // 2. Send the task prompt
      await sendWhatsAppMessage(page, input, icfg.sendSelector, prompt);

      if (db && task?.id) {
        appendLog(db, {
          entityType: 'chat',
          entityId: 'instinct',
          event: 'whatsapp_prompt_sent',
          actor: 'instinct',
          detail: { taskId: task.id, chatName: icfg.chatName },
          ts: nowIso(),
        });
      }

      // 3. Wait for response; if still working / silent after initialWaitMs,
      //    ask for progress and how many more minutes to wait, then wait for final answer.
      const startedAt = Date.now();
      let lastCheckSentAt = startedAt;
      let nextWaitDurationMs = icfg.initialWaitMs;
      let progressChecks = 0;
      let lastSeenCount = baselineCount;
      let lastChangeAt = 0;
      let collectedChunks = [];
      const rateRe = new RegExp(icfg.rateLimitRegex, 'i');

      while (Date.now() - startedAt < icfg.timeoutMs) {
        const msgs = await readIncomingMessages(page, icfg.incomingSelector);
        if (msgs.length > baselineCount) {
          const newMsgs = msgs.slice(baselineCount);
          const combined = newMsgs.join('\n\n').trim();

          if (rateRe.test(combined)) {
            throw new AdapterError('Instinct rate limit detected in WhatsApp reply', {
              code: 'RATE_LIMITED',
              retryAfterMs: 15 * 60 * 1000,
            });
          }

          if (msgs.length !== lastSeenCount || combined !== collectedChunks.join('\n\n').trim()) {
            lastSeenCount = msgs.length;
            collectedChunks = newMsgs;
            lastChangeAt = Date.now();
          }

          const latestBubble = newMsgs[newMsgs.length - 1] || '';
          const etaMinutes = parseWaitMinutesHint(latestBubble);
          if (etaMinutes && isInterimAck(latestBubble)) {
            // Extend next wait window by Instinct's stated minutes (+ small buffer)
            nextWaitDurationMs = Math.max(nextWaitDurationMs, etaMinutes * 60 * 1000 + 15000);
          }

          // Check if we have a substantive final reply (not just a short "working on it" ack) and it stabilized
          const substantive = newMsgs.filter((m) => !isInterimAck(m));
          if (substantive.length > 0 && Date.now() - lastChangeAt >= icfg.stableMs) {
            const finalReply = newMsgs.join('\n\n').trim();
            return {
              reply: finalReply,
              progressChecks,
              tokensIn: Math.ceil(prompt.length / 4),
              tokensOut: Math.ceil(finalReply.length / 4),
              costUsd: 0,
            };
          }
        }

        // If enough wait time elapsed without a final answer, ask Instinct for progress + ETA
        if (Date.now() - lastCheckSentAt >= nextWaitDurationMs) {
          if (progressChecks >= icfg.maxProgressChecks) {
            break;
          }
          progressChecks++;
          lastCheckSentAt = Date.now();
          nextWaitDurationMs = icfg.progressCheckIntervalMs;

          await sendWhatsAppMessage(page, input, icfg.sendSelector, icfg.progressPrompt);

          if (db && task?.id) {
            appendLog(db, {
              entityType: 'chat',
              entityId: 'instinct',
              event: 'whatsapp_progress_check_sent',
              actor: 'instinct',
              detail: { taskId: task.id, progressChecks, prompt: icfg.progressPrompt },
              ts: nowIso(),
            });
          }
        }

        await page.waitForTimeout(icfg.pollIntervalMs);
      }

      // If we received any reply at all before timeout, return it if substantive; otherwise retry later
      const finalMsgs = await readIncomingMessages(page, icfg.incomingSelector);
      const newMsgs = finalMsgs.slice(baselineCount);
      const substantive = newMsgs.filter((m) => !isInterimAck(m));
      if (substantive.length > 0) {
        const finalReply = newMsgs.join('\n\n').trim();
        return {
          reply: finalReply,
          progressChecks,
          tokensIn: Math.ceil(prompt.length / 4),
          tokensOut: Math.ceil(finalReply.length / 4),
          costUsd: 0,
        };
      }

      throw new AdapterError(`Instinct did not return a final response after ${progressChecks} progress check(s)`, {
        code: 'TIMEOUT',
        retriable: true,
        detail: { progressChecks, partialReplies: newMsgs },
      });
    } catch (err) {
      if (err instanceof AdapterError) throw err;
      throw new AdapterError(`Instinct WhatsApp Web error: ${err.message}`, {
        code: 'NETWORK',
        retriable: true,
      });
    }
  },
};
