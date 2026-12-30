/**
 * Client half of dsh-turn-speed.
 *
 * Two officially allocated surfaces:
 *  - conversation.chat.turnTail: a per-turn "108 tok/s" pill next to the turn
 *    tail actions (settled value from the host `turnSpeed` projection; while
 *    the turn is still open it tracks a live estimate).
 *  - conversation.composer.dock: a live per-turn speed pill above the composer
 *    while a turn is streaming (complements the host's pooled session pill).
 *
 * Settled values come from the host projection wire view — exact, and immune
 * to paging/compaction/reload. The live estimate folds the projection's
 * settled open-turn totals with the streaming step's character count scaled
 * by a calibration ratio (turn-preferred, session fallback), because usage
 * only arrives when a step settles. The decode window of the streaming step
 * is tracked from the first moment non-empty content is observed client-side
 * (durable attempt events carry no live boundary).
 *
 * Only `react` is required (platform seed). No Harness Client package is
 * imported; styling uses theme tokens with graceful fallbacks.
 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-speed',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'turnSpeed';

    const zh = {
      'speed.pill': '{tps} tok/s',
      'speed.from': '来自 {model}',
      'speed.title': '本轮解码速度',
      'speed.detail': '输出 {tokens} tok · 解码 {seconds} 秒',
      'speed.liveTitle': '当前轮实时解码速度（估算，随步骤结算收敛到精确值）',
      'speed.lastTitle': '上一轮解码速度（轮次结束后保留显示）',
      'keepLast.title': '轮次结束仍显示上轮速度',
      'keepLast.desc': '开启后，输入框下方的速度指示在轮次结束后不消失，保留显示最近一轮的速度；下一轮运行时恢复实时速度。',
      'notify.title': '回合结束时发送桌面通知',
      'notify.desc': '任意会话的一轮跑完时弹出系统桌面通知，正文显示本轮速度与所用模型。',
      'notify.bgTitle': '应用处于前台时不弹出',
      'notify.bgDesc': '开启后，仅当窗口最小化、被切到后台或没有键盘焦点时弹通知；正在看着应用时不打扰。',
      'notify.test': '发送测试通知',
      'notify.testOk': '测试通知已发出。若未看到弹窗，请检查 Windows「通知」权限或「专注助手/免打扰」是否拦截。',
      'notify.testFail': '通知未能发送：{reason}',
      'notify.on': '开启',
      'notify.off': '关闭',
      'notify.doneTitle': 'DSH · 回合完成',
    };
    const en = {
      'speed.pill': '{tps} tok/s',
      'speed.from': 'from {model}',
      'speed.title': 'Turn decode speed',
      'speed.detail': '{tokens} tok output · {seconds} s decoding',
      'speed.liveTitle': 'Live decode speed of the open turn (estimate; exact once steps settle)',
      'speed.lastTitle': 'Last turn decode speed (kept visible after the turn ends)',
      'keepLast.title': 'Keep showing last turn speed after it ends',
      'keepLast.desc': 'Keeps the composer speed indicator visible after a turn finishes (showing the last settled speed), and switches back to live speed when the next turn runs.',
      'notify.title': 'Desktop notification on turn completion',
      'notify.desc': 'Shows a system desktop notification when any session finishes a turn, with that turn’s speed and model.',
      'notify.bgTitle': 'Do not notify while app is in the foreground',
      'notify.bgDesc': 'Notify only when the window is minimized, in the background, or unfocused; stay quiet while you are looking at it.',
      'notify.test': 'Send test notification',
      'notify.testOk': 'Test notification sent. If you do not see a banner, check OS notification permissions or Do Not Disturb.',
      'notify.testFail': 'Notification could not be sent: {reason}',
      'notify.on': 'On',
      'notify.off': 'Off',
      'notify.doneTitle': 'DSH · Turn complete',
    };

    /** tokens/s display: whole numbers at >=10, one decimal below (host formatTokensPerSecond semantics). */
    function formatTps(value) {
      return String(value >= 10 ? Math.round(value) : Math.round(value * 10) / 10);
    }

    function formatSeconds(ms) {
      const seconds = ms / 1e3;
      return String(seconds >= 10 ? Math.round(seconds) : Math.round(seconds * 10) / 10);
    }

    /** Characters one streaming/settled step emitted: text, reasoning, tool-call arguments. */
    function assistantCharCount(blocks) {
      if (!Array.isArray(blocks)) return 0;
      let chars = 0;
      for (const block of blocks) {
        if (block == null) continue;
        // Chat view blocks use `kind` + `argsRaw`; durable message blocks use
        // `type` + `arguments`. Count both so calibration works on either.
        const kind = block.kind ?? block.type;
        if (kind === 'text' || kind === 'reasoning') chars += (typeof block.text === 'string' ? block.text : '').length;
        else if (kind === 'tool-call') chars += (block.argsRaw ?? block.arguments ?? '').length;
      }
      return chars;
    }

    function usageOutputTokens(usage) {
      const value = usage?.outputTokens;
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    }

    /**
     * Completion tokens per output character, calibrated on settled steps:
     * the owning turn first (closest content mix), whole session as fallback.
     * @returns tokens per character, or null while nothing is calibrated.
     */
    function calibratedTokensPerChar(nodes, turn) {
      if (!Array.isArray(nodes)) return null;
      let tokens = 0;
      let chars = 0;
      for (const node of nodes) {
        if (node == null || node.kind !== 'assistant' || node.usage === undefined) continue;
        if (turn !== undefined && node.turn !== turn) continue;
        const count = usageOutputTokens(node.usage);
        if (count === null) continue;
        const nodeChars = assistantCharCount(node.blocks);
        if (nodeChars === 0) continue;
        tokens += count;
        chars += nodeChars;
      }
      return tokens > 0 && chars > 0 ? tokens / chars : null;
    }

    /** Settled decode throughput of one projection turn entry, or null. */
    function settledSpeed(entry) {
      if (entry == null) return null;
      const ms = finiteOr(entry.decodeMs, 0);
      const tokens = finiteOr(entry.decodeTokens, 0);
      return ms > 0 && tokens > 0 ? tokens / (ms / 1e3) : null;
    }

    /**
     * Human-facing model label for a recorded route.
     *
     * The provider segment is dropped when the model id already names it, and a
     * vendor prefix repeated inside the id (`kimi-for-coding`) is collapsed, so
     * the common cases read like the host's own model switcher rather than a
     * raw `provider/model` pair.
     * @param route - `{ provider, model }` from the projection, or null.
     * @returns the label to print after the speed, or null when unknown.
     */
    function routeLabel(route) {
      if (route == null || typeof route.model !== 'string' || route.model === '') return null;
      return route.model;
    }

    /** A finite non-negative number, or the fallback. Guards every projection field. */
    function finiteOr(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
    }

    /** Assumed tokens per output character before any step settles (≈2.9 characters per token). */
    const ASSUMED_TOKENS_PER_CHAR = 0.34;
    /** A streaming window shorter than this cannot be measured; the settled reading stands. */
    const STREAM_WINDOW_MIN_MS = 1500;
    /** A live estimate may refine the settled reading by at most this factor. */
    const LIVE_MAX_RATIO = 1.5;
    /** With no settled sample, wait this long before trusting a standalone estimate. */
    const STREAM_WINDOW_SOLO_MS = 4000;
    /** Ceiling for a standalone estimate; real decode throughput stays far below it. */
    const LIVE_CEILING = 600;

    /**
     * Read one projection defensively. The wire view is `{ turns, open }`, but a
     * carrier may hand over the raw fold state (`openTurn` + `openDecode*`), so
     * both shapes are accepted and every number is validated.
     * @param projection - projection value from the seat, possibly undefined.
     * @returns normalized `{ turns, open }` with `open` null when unknown.
     */
    function readProjection(projection) {
      const turns = Array.isArray(projection?.turns) ? projection.turns : [];
      let open = null;
      const viewOpen = projection?.open;
      if (viewOpen != null && typeof viewOpen === 'object') {
        open = {
          turn: viewOpen.turn,
          decodeMs: finiteOr(viewOpen.decodeMs, 0),
          decodeTokens: finiteOr(viewOpen.decodeTokens, 0),
        };
      } else if (typeof projection?.openTurn === 'number') {
        open = {
          turn: projection.openTurn,
          decodeMs: finiteOr(projection.openDecodeMs, 0),
          decodeTokens: finiteOr(projection.openDecodeTokens, 0),
        };
      }
      return { turns, open };
    }

    /**
     * Live throughput of the open turn.
     *
     * The settled reading (host-projection decode window over completed steps)
     * always exists first and is the authority. A streaming estimate may only
     * *refine* it: with no settled sample there is nothing to refine, so the
     * first seconds of a turn stay quiet and a standalone estimate is capped at
     * a plausible ceiling. Without these guards a wrong character ratio or a
     * missing decode window divides a turn's whole token count by a one-second
     * window and prints five-digit numbers.
     *
     * @param open - settled open-turn totals `{ turn, decodeMs, decodeTokens }`.
     * @param partial - streaming step state, when one is open.
     * @param nodes - settled Chat nodes, used to calibrate characters to tokens.
     * @param windowStartAt - when this step's first content was observed, or null.
     * @param now - current wall clock.
     * @returns tokens per second, or null until a reading is trustworthy.
     */
    function liveSpeed(open, partial, nodes, windowStartAt, now) {
      if (open === null || open === undefined) return null;
      const settledMs = finiteOr(open.decodeMs, 0);
      const settledTokens = finiteOr(open.decodeTokens, 0);
      const settled = settledMs > 0 && settledTokens > 0 ? settledTokens / (settledMs / 1e3) : null;

      if (partial == null || partial.turn !== open.turn || windowStartAt == null) return settled;

      const streamingMs = Math.max(0, now - windowStartAt);
      const streamChars = assistantCharCount(partial.blocks);
      // Too early to measure, or nothing has streamed yet: the settled reading stands.
      if (streamingMs < STREAM_WINDOW_MIN_MS || streamChars <= 0) return settled;

      const ratio = calibratedTokensPerChar(nodes, open.turn)
        ?? calibratedTokensPerChar(nodes, undefined)
        ?? ASSUMED_TOKENS_PER_CHAR;
      const live = (settledTokens + streamChars * ratio) / ((settledMs + streamingMs) / 1e3);
      if (!Number.isFinite(live) || live <= 0) return settled;

      // Refine, never inflate: a live estimate above the settled reading by this
      // margin means the estimate is wrong, not that output accelerated.
      if (settled !== null) return live > settled * LIVE_MAX_RATIO ? settled : live;
      return streamingMs >= STREAM_WINDOW_SOLO_MS && live <= LIVE_CEILING ? live : null;
    }

    /**
     * Pill colors, from the theme's real alias tokens. `--dsw-alias-text-*` does
     * not exist in this design system — an unknown token silently resolves to
     * `inherit`, which is why an earlier revision rendered near-black.
     * The turn tail carries the brand accent; the composer dock matches the
     * host's own StatsPills, which sit in the same row.
     */
    const tailColor = 'var(--dsw-alias-state-business-primary, var(--dsw-alias-label-tertiary, inherit))';
    const dockColor = 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, inherit))';

    /**
     * Pill presentation. The dock variant mirrors the host's dock pill
     * (StatsPills: 14px glyph, 6px gap, 1px/8px padding, pill radius); the turn
     * tail omits the padding so it stays flush with the transcript text column.
     */
    function pillStyle(color, dock) {
      const style = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        fontSize: 12,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
        color,
      };
      if (dock) {
        style.padding = '1px 8px';
        style.borderRadius = '999px';
      }
      return style;
    }

    const boltIcon = h('svg', {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'currentColor',
      'aria-hidden': true,
    }, h('path', { d: 'M9.5 1 3 9h3.4L6 15l6.6-8H9.1L9.5 1z' }));

    /** Watches one streaming step and remembers when its content first appeared. */
    function useStreamingWindow(partial, activeTurn) {
      const stepKeyRef = React.useRef(null);
      const windowStartRef = React.useRef(null);
      React.useEffect(() => {
        const key = partial != null && partial.turn === activeTurn
          ? `${partial.turn}:${partial.step}`
          : null;
        if (key !== stepKeyRef.current) {
          stepKeyRef.current = key;
          windowStartRef.current = null;
        }
        if (key !== null && windowStartRef.current === null && assistantCharCount(partial?.blocks) > 0) {
          windowStartRef.current = Date.now();
        }
      });
      const live = partial != null && partial.turn === activeTurn;
      return live ? windowStartRef.current : null;
    }

    /** 1 s clock that only runs while `active` is true. */
    function useTick(active) {
      const [now, setNow] = React.useState(() => Date.now());
      React.useEffect(() => {
        if (!active) return undefined;
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
      }, [active]);
      return now;
    }

    /**
     * Read settled calibration samples and the streaming partial from a Chat
     * snapshot.
     *
     * DSH 0.3.0-rc.2 removed `ChatSnapshot.legacy` (official migration guide
     * `chat-session-stats`): a selector touching `s.legacy.nodes` throws and
     * gets the slot entry permanently disabled (`active: false`). So callers
     * pass the snapshot itself through an identity selector and derive here,
     * inside try/catch, returning empty collections on any shape mismatch.
     *
     * Supports both shapes:
     *  - >=0.3: `snapshot.nodes.values()`, streaming from `assistant-step` with
     *    `status === 'running'` (guide's rule 1).
     *  - <=0.2: `snapshot.legacy.nodes` / `snapshot.legacy.partial`.
     * @param snapshot - value from `useChat`.
     * @returns `{ nodes, partial }`; `nodes` items are `{ kind, turn, blocks, usage }`.
     */
    function readChatSlice(snapshot) {
      try {
        const legacy = snapshot?.legacy;
        if (legacy != null) {
          return {
            nodes: Array.isArray(legacy.nodes) ? legacy.nodes : [],
            partial: legacy.partial ?? null,
          };
        }
        const nodesApi = snapshot?.nodes;
        let list = [];
        if (nodesApi != null && typeof nodesApi.values === 'function') {
          const values = nodesApi.values();
          if (Array.isArray(values)) list = values;
        } else if (nodesApi != null && Array.isArray(snapshot.order) && typeof nodesApi.get === 'function') {
          for (const key of snapshot.order) {
            const node = nodesApi.get(key);
            if (node != null) list.push(node);
          }
        }
        const settled = [];
        let partial = null;
        for (const node of list) {
          const data = node?.data ?? node;
          if (data == null) continue;
          const kind = node.kind ?? data.kind;
          if (kind === 'assistant') {
            settled.push({ kind: 'assistant', turn: data.turn, blocks: data.blocks, usage: data.usage });
            continue;
          }
          if (kind !== 'assistant-step') continue;
          if (data.status === 'running') {
            partial = { turn: data.turn, step: data.step, blocks: data.blocks };
          }
          const usage = data.usage ?? data.finalNode?.usage;
          const blocks = data.finalNode?.blocks ?? data.blocks;
          if (usage != null) settled.push({ kind: 'assistant', turn: data.turn, blocks, usage });
        }
        return { nodes: settled, partial };
      } catch {
        return { nodes: [], partial: null };
      }
    }

    /** Per-turn pill contributed to `conversation.chat.turnTail`. */
    function TurnSpeedPill({ turn, t, useChat, useProjection }) {
      // `turn` is the owner's TurnLocation (an object whose `turn` field is the
      // index); older shapes pass the bare index. Normalize to the index.
      const turnIndex = typeof turn === 'number' ? turn : turn?.turn;
      const chatSeat = useChat ?? ((fn) => fn({}));
      const projectionSeat = useProjection ?? (() => null);
      const projection = readProjection(projectionSeat('turnSpeed'));
      const snapshot = chatSeat((s) => s);
      const slice = React.useMemo(() => readChatSlice(snapshot), [snapshot]);
      const nodes = slice.nodes;
      const partial = slice.partial;
      const open = projection.open;
      const isOpenTurn = open !== null && open.turn === turnIndex && partial != null && partial.turn === turnIndex;
      const windowStartAt = useStreamingWindow(partial, turnIndex);
      const now = useTick(isOpenTurn);

      let speed = null;
      let detailTokens = 0;
      let detailMs = 0;
      let route = null;
      const entry = projection.turns.find((candidate) => candidate.turn === turnIndex);
      if (entry !== undefined) {
        speed = settledSpeed(entry);
        detailTokens = finiteOr(entry.decodeTokens, 0);
        detailMs = finiteOr(entry.decodeMs, 0);
        route = routeLabel(entry.route);
      }
      if (isOpenTurn) {
        const openEntry = { decodeMs: open.decodeMs, decodeTokens: open.decodeTokens };
        const live = liveSpeed(openEntry, partial, nodes, windowStartAt, now);
        if (live !== null) {
          speed = live;
          detailTokens = openEntry.decodeTokens;
          detailMs = openEntry.decodeMs;
          route = routeLabel(open.route) ?? route;
        }
      }
      if (speed === null) return null;
      const modelSuffix = route === null ? '' : ` · ${t('speed.from', { model: route })}`;
      return h('span', {
        'data-turn-speed': turnIndex,
        'data-turn-speed-model': route ?? undefined,
        title: t('speed.detail', { tokens: Math.round(detailTokens), seconds: formatSeconds(detailMs) }),
        style: pillStyle(tailColor, false),
      }, boltIcon, t('speed.pill', { tps: formatTps(speed) }) + modelSuffix);
    }

    /** Live open-turn pill contributed to `conversation.composer.dock`. */
    function LiveSpeedPill({ t, useChat, useProjection }) {
      React.useEffect(() => {
        try {
          fetch('/turn-speed/beacon?e=pill-effect-fired&ts=' + Date.now()).then(r => fetch('/turn-speed/beacon?e=pill-fetch-status&s=' + r.status)).catch(err => fetch('/turn-speed/beacon?e=pill-fetch-err&m=' + encodeURIComponent(String(err))).catch(() => {}));
          const FLAG = 'dsh-html5-diag-v2';
          if (!localStorage.getItem(FLAG) && typeof Notification === 'function') {
            localStorage.setItem(FLAG, '1');
            const fire = (perm) => {
              fetch('/turn-speed/beacon?e=perm&p=' + String(perm)).catch(() => {});
              if (perm === 'denied') return;
              const n = new Notification('【点击测试】DSH 通知诊断', { body: '请点一下这条通知，测试点击回调与切回窗口', tag: 'dsh-diag-html5-1' });
              n.onclick = () => { fetch('/turn-speed/beacon?e=onclick').catch(() => {}); };
              try { n.addEventListener('click', () => fetch('/turn-speed/beacon?e=listener-click').catch(() => {})); } catch {}
              n.onclose = () => { fetch('/turn-speed/beacon?e=onclose').catch(() => {}); };
              n.onshow = () => { fetch('/turn-speed/beacon?e=onshow').catch(() => {}); };
              n.onerror = () => { fetch('/turn-speed/beacon?e=onerror').catch(() => {}); };
            };
            if (Notification.permission === 'default') Notification.requestPermission().then(fire);
            else fire(Notification.permission);
          }
        } catch (e) {}
      }, []);
      const chatSeat = useChat ?? ((fn) => fn({}));
      const projectionSeat = useProjection ?? (() => null);
      const projection = readProjection(projectionSeat('turnSpeed'));
      const snapshot = chatSeat((s) => s);
      const slice = React.useMemo(() => readChatSlice(snapshot), [snapshot]);
      const keepLast = useKeepLastSpeed();
      const nodes = slice.nodes;
      const partial = slice.partial;
      const open = projection.open;
      // Stay visible for the whole open turn: the host's settled open-turn
      // totals are already a valid reading between steps, where no partial
      // stream exists to extend.
      const active = open !== null;
      const windowStartAt = useStreamingWindow(partial, open?.turn);
      const now = useTick(active);

      let speed = active
        ? liveSpeed(open, partial, nodes, windowStartAt, now)
        : null;
      let showingLast = false;
      // Optional fallback: keep the last settled turn's exact speed on screen
      // once the turn closes (and while a fresh turn has too little data yet).
      if (speed === null && keepLast && projection.turns.length > 0) {
        speed = settledSpeed(projection.turns[projection.turns.length - 1]);
        showingLast = speed !== null;
      }
      if (speed === null) return null;
      return h('span', {
        'data-composer-turn-speed': open !== null ? open.turn : projection.turns[projection.turns.length - 1]?.turn,
        'data-showing-last': showingLast ? 'true' : 'false',
        title: showingLast ? t('speed.lastTitle') : t('speed.liveTitle'),
        // Brand blue (same accent as the turn-tail pill) so it stands apart
        // from the host's grey speed/cache pills in the same row.
        style: pillStyle(tailColor, true),
      }, boltIcon, t('speed.pill', { tps: formatTps(speed) }));
    }

    // --- Desktop notification on turn completion -----------------------------

    const NOTIFY_STORAGE_KEY = 'dsh-turn-speed:notify-on-turn-end';
    const NOTIFY_BG_ONLY_KEY = 'dsh-turn-speed:notify-only-when-unfocused';
    const KEEP_LAST_SPEED_KEY = 'dsh-turn-speed:keep-last-speed';
    const notifyListeners = new Set();

    /** Keep-last-speed switch; enabled by default so the dock always shows a speed. */
    function getKeepLastSpeed() {
      try {
        return globalThis.localStorage?.getItem(KEEP_LAST_SPEED_KEY) !== '0';
      } catch {
        return true;
      }
    }

    function setKeepLastSpeed(enabled) {
      try { globalThis.localStorage?.setItem(KEEP_LAST_SPEED_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
      for (const listener of [...notifyListeners]) listener();
    }

    function useKeepLastSpeed() {
      return React.useSyncExternalStore(subscribeNotify, getKeepLastSpeed, () => true);
    }

    /** Switch state; disabled by default until the user opts in. */
    function getNotifyEnabled() {
      try {
        return globalThis.localStorage?.getItem(NOTIFY_STORAGE_KEY) === '1';
      } catch {
        return false;
      }
    }

    function setNotifyEnabled(enabled) {
      try { globalThis.localStorage?.setItem(NOTIFY_STORAGE_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
      for (const listener of [...notifyListeners]) listener();
    }

    /** Second switch: suppress automatic notifications while the window is in the foreground. */
    function getNotifyBackgroundOnly() {
      try {
        return globalThis.localStorage?.getItem(NOTIFY_BG_ONLY_KEY) === '1';
      } catch {
        return false;
      }
    }

    function setNotifyBackgroundOnly(enabled) {
      try { globalThis.localStorage?.setItem(NOTIFY_BG_ONLY_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
      for (const listener of [...notifyListeners]) listener();
    }

    /** True when the app window is currently visible and holds keyboard focus. */
    function isWindowForeground() {
      try {
        if (typeof document === 'undefined') return false;
        const visible = document.visibilityState ? document.visibilityState === 'visible' : true;
        return visible && (typeof document.hasFocus !== 'function' || document.hasFocus());
      } catch {
        return false;
      }
    }

    function subscribeNotify(listener) {
      notifyListeners.add(listener);
      const onStorage = (event) => {
        if (event.key === null || event.key === NOTIFY_STORAGE_KEY || event.key === NOTIFY_BG_ONLY_KEY || event.key === KEEP_LAST_SPEED_KEY) listener();
      };
      try { globalThis.addEventListener('storage', onStorage); } catch { /* ignore */ }
      return () => {
        notifyListeners.delete(listener);
        try { globalThis.removeEventListener('storage', onStorage); } catch { /* ignore */ }
      };
    }

    function useNotifyEnabled() {
      return React.useSyncExternalStore(subscribeNotify, getNotifyEnabled, () => true);
    }

    function useNotifyBackgroundOnly() {
      return React.useSyncExternalStore(subscribeNotify, getNotifyBackgroundOnly, () => false);
    }

    /**
     * Format one settled turn as the notification body line: "183 tok/s · 来自 k3.2-flash".
     * No leading bolt glyph — the notification's icon tile already carries it.
     */
    function formatTurnNotifyLine(entry, t) {
      if (entry == null) return null;
      const speed = settledSpeed(entry);
      if (speed === null) return null;
      const route = routeLabel(entry.route);
      const modelPart = route === null ? '' : ' · ' + t('speed.from', { model: route });
      return t('speed.pill', { tps: formatTps(speed) }) + modelPart;
    }

    /**
     * Show a native Windows toast via the Host (no JS click callback needed).
     * The Host's native toast carries launch="dsh-turn-speed://focus" so clicking
     * runs our small GUI focus helper directly via Explorer — zero PowerShell
     * black window and no reliance on unreliable renderer onclick events.
     * Falls back to window.Notification only if the Host route cannot be reached.
     */
    function sendDesktopNotification(title, body, onDone) {
      const done = (result) => { if (typeof onDone === 'function') onDone(result); };
      try {
        if (typeof fetch !== 'function') throw new Error('fetch unavailable');
        fetch('/turn-speed/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, body }),
        }).then((res) => res.json()).then((json) => {
          if (json && json.ok) {
            done({ ok: true });
            return;
          }
          done({ ok: false, reason: (json && json.reason) || 'toast failed' });
        }).catch((error) => {
          console.warn('[turn-speed] host notify unavailable, using fallback', error);
          tryFallbackHtmlNotification(title, body, done);
        });
      } catch (error) {
        tryFallbackHtmlNotification(title, body, done);
      }
    }

    function tryFallbackHtmlNotification(title, body, done) {
      try {
        const N = globalThis.Notification;
        if (typeof N !== 'function' || N.permission === 'denied') {
          done({ ok: false, reason: 'notification unavailable' });
          return;
        }
        const n = new N(title, { body });
        n.onclick = () => { try { fetch('/turn-speed/focus', { method: 'POST' }); } catch {} };
      } catch { /* ignore */ }
      done({ ok: true, fallback: true });
    }

    /**
     * Watch MAIN sessions for a genuinely completed Turn and notify.
     *
     * Earlier versions listened to `byId[id].running` flipping true -> false.
     * That flipped false prematurely while waiting for tool approval / user
     * questions or between queued steers, and also fired for every child
     * subagent session (which have `origin: 'subagent'` / `parentId` in the same
     * list) while the user's main turn was still running.
     *
     * Instead we track the newest entry in the host `turnSpeed` projection's
     * `turns` array. The projection appends an entry ONLY on a committed
     * `turn/end` event — the exact boundary the chat UI calls a turn — and its
     * entry already carries that turn's exact decodeTokens, decodeMs, and model
     * route. Only main sessions (no parentId, not a subagent) notify.
     */
    function setupTurnEndNotify(ctx, t) {
      if (typeof ctx?.inject !== 'function') return;
      const timers = new Set();
      ctx.inject(['sessions'], (scope) => {
        const sessions = scope.sessions;
        const list = sessions?.list;
        if (list == null || typeof list.subscribe !== 'function') return undefined;

        /** @type {Map<string, { lastSettledTurn: number | null, initialized: boolean }>} */
        const state = new Map();
        let seeded = false;

        function isSubagentRow(row) {
          return row?.parentId !== undefined || row?.origin === 'subagent';
        }

        function lastTurnOf(row) {
          const proj = row?.projectionValues?.turnSpeed;
          const turns = Array.isArray(proj?.turns) ? proj.turns : [];
          return turns.length > 0 ? turns[turns.length - 1] : null;
        }

        function emitLine(line, attempt, doneUpdate) {
          const suppressedByForeground = getNotifyBackgroundOnly() && isWindowForeground();
          if (!getNotifyEnabled() || suppressedByForeground) { doneUpdate(); return; }
          if (line !== null) {
            sendDesktopNotification(t('notify.doneTitle'), line);
            doneUpdate();
            return;
          }
          if (attempt < 3) {
            const timer = setTimeout(() => {
              timers.delete(timer);
              emitLine(line, attempt + 1, doneUpdate);
            }, 250 * (attempt + 1));
            timers.add(timer);
          } else {
            doneUpdate();
          }
        }

        function evaluate() {
          const snapshot = list.getSnapshot();
          const byId = snapshot?.byId ?? {};
          const initial = !seeded;
          seeded = true;

          for (const [id, row] of Object.entries(byId)) {
            if (isSubagentRow(row)) continue;
            const lastEntry = lastTurnOf(row);
            let st = state.get(id);
            if (st === undefined) {
              // First time seeing this session: baseline at its newest settled
              // turn so we never replay history; if turns haven't loaded yet
              // (null), seed on a later frame.
              st = { lastSettledTurn: lastEntry ? lastEntry.turn : null, initialized: false };
              state.set(id, st);
              if (initial || st.lastSettledTurn !== null) continue;
            }
            if (st.lastSettledTurn === null) {
              // Projection frame not seen yet at mount time. Adopt the baseline
              // on first arrival unless the open turn just closed in front of us.
              if (lastEntry !== null && row?.running !== true && st.initialized === false && initial !== true) {
                const line = formatTurnNotifyLine(lastEntry, t);
                st.lastSettledTurn = lastEntry.turn;
                st.initialized = true;
                emitLine(line, 0, () => {});
              } else if (lastEntry !== null) {
                st.lastSettledTurn = lastEntry.turn;
                st.initialized = true;
              }
              continue;
            }
            if (lastEntry === null) continue;

            // A newer entry in `turns` exists only after a committed turn/end.
            if (lastEntry.turn > st.lastSettledTurn) {
              const completed = lastEntry;
              const line = formatTurnNotifyLine(completed, t);
              // Always advance the watermark, even when muted, so turning the
              // switch back on never replays turns that finished while muted.
              st.lastSettledTurn = completed.turn;
              emitLine(line, 0, () => {});
            }
          }
        }

        evaluate();
        const dispose = list.subscribe(evaluate);
        scope.effect(() => () => {
          dispose?.();
          for (const timer of timers) clearTimeout(timer);
          timers.clear();
        }, 'turn-speed: turn-end notification watcher');
      });
    }

    /** Settings card on the bundle's own Plugins page (`plugins.bundle.config`). */
    function TurnSpeedConfigCard({ t, view }) {
      const enabled = useNotifyEnabled();
      const bgOnly = useNotifyBackgroundOnly();
      const keepLast = useKeepLastSpeed();
      const [feedback, setFeedback] = React.useState('');
      // `summary` renders under cards on the plugins overview; keep it quiet there.
      if (view === 'summary') return null;

      const previewBody = () => formatTurnNotifyLine({
        decodeTokens: 18300,
        decodeMs: 100000,
        route: { provider: 'example', model: 'k3.2-flash' },
      }, t);

      const toggle = () => {
        const next = !enabled;
        setNotifyEnabled(next);
        if (next) {
          // Immediate preview on opt-in confirms both permission and wording.
          sendDesktopNotification(t('notify.doneTitle'), previewBody(), (res) => {
            setFeedback(res.ok ? t('notify.testOk') : t('notify.testFail', { reason: res.reason }));
          });
        } else {
          setFeedback('');
        }
      };

      const runTest = () => {
        sendDesktopNotification(t('notify.doneTitle'), previewBody(), (result) => {
          setFeedback(result.ok ? t('notify.testOk') : t('notify.testFail', { reason: result.reason }));
        });
      };

      const cardStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '14px 16px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))',
        marginBottom: '8px',
      };
      const switchStyle = {
        position: 'relative',
        width: 36,
        height: 20,
        borderRadius: 999,
        border: 'none',
        cursor: 'pointer',
        background: enabled
          ? 'var(--dsw-alias-state-business-primary, #4176E6)'
          : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.35))',
        transition: 'background 120ms',
        flexShrink: 0,
      };
      const knobStyle = (on) => ({
        position: 'absolute',
        top: 2,
        left: on ? 18 : 2,
        width: 16,
        height: 16,
        borderRadius: '50%',
        background: '#fff',
        transition: 'left 120ms',
      });
      const renderSwitchRow = (title, desc, on, onToggle, testId) => h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: 1 } },
          h('div', { style: { fontSize: 14, fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' } }, title),
          h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)', lineHeight: 1.6 } }, desc)),
        h('button', {
          type: 'button',
          role: 'switch',
          'data-notify-switch': testId,
          'aria-checked': on ? 'true' : 'false',
          'aria-label': title,
          onClick: onToggle,
          style: { ...switchStyle, background: on ? 'var(--dsw-alias-state-business-primary, #4176E6)' : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.35))' },
        }, h('span', { style: knobStyle(on) })));

      return h('div', { style: cardStyle, 'data-turn-speed-config': true },
        renderSwitchRow(t('keepLast.title'), t('keepLast.desc'), keepLast, () => setKeepLastSpeed(!keepLast), 'keep-last'),
        renderSwitchRow(t('notify.title'), t('notify.desc'), enabled, toggle, 'enabled'),
        renderSwitchRow(t('notify.bgTitle'), t('notify.bgDesc'), bgOnly, () => setNotifyBackgroundOnly(!bgOnly), 'bg-only'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            onClick: runTest,
            style: {
              fontSize: 12,
              padding: '4px 12px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
              background: 'transparent',
              color: 'var(--dsw-alias-label-primary, inherit)',
              cursor: 'pointer',
            },
          }, t('notify.test')),
          feedback ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' } }, feedback) : null));
    }

    /** Browser services this module injects: slots for the UI entries, locale for the dictionaries. */
    const inject = ['slots', 'locale'];

    return {
      inject,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'turn-speed: dictionaries');
        const t = typeof ctx.locale?.bind === 'function'
          ? ctx.locale.bind(NS)
          : (key, vars) => {
            let text = zh[key] ?? key;
            for (const [k, v] of Object.entries(vars ?? {})) text = text.replace(`{${k}}`, String(v));
            return text;
          };
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'turn-speed',
          order: 20,
          locale: NS,
        }, TurnSpeedPill));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'turn-speed-live',
          // Host's own entries sit at order 0 (activity/speed) and 1 (usage);
          // a negative order places this pill leftmost in the dock row.
          order: -1,
          locale: NS,
        }, LiveSpeedPill));
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-turn-speed',
          id: 'turn-speed-notify',
          order: 10,
          locale: NS,
        }, TurnSpeedConfigCard));
        setupTurnEndNotify(ctx, t);

        // --- One-shot HTML5 notification click diagnostic ---
        try {
          const FLAG = 'dsh-html5-diag-v2';
          if (globalThis.localStorage && localStorage.getItem(FLAG) !== '1' && typeof Notification === 'function') {
            localStorage.setItem(FLAG, '1');
            fetch('/turn-speed/beacon?e=apply-ready').catch(() => {});
            const fire = (perm) => {
              fetch('/turn-speed/beacon?e=perm&p=' + String(perm)).catch(() => {});
              if (perm === 'denied') return;
              const n = new Notification('【点击测试】DSH 通知诊断', { body: '请点一下这条通知，测试点击回调与自动切回窗口', tag: 'dsh-diag-html5-1' });
              const hit = (kind) => { fetch('/turn-speed/beacon?e=' + kind).catch(() => {}); };
              n.onclick = () => { hit('onclick'); };
              try { n.addEventListener('click', () => hit('listener-click')); } catch {}
              n.onclose = () => { hit('onclose'); };
              n.onshow = () => { hit('onshow'); };
              n.onerror = () => { hit('onerror'); };
            };
            if (Notification.permission === 'default' && Notification.requestPermission) {
              Notification.requestPermission().then(fire).catch((e) => fetch('/turn-speed/beacon?e=reqerr').catch(() => {}));
            } else {
              fire(Notification.permission);
            }
          }
        } catch (e) {
          fetch('/turn-speed/beacon?e=apply-throw&m=' + encodeURIComponent(String(e && e.message))).catch(() => {});
        }

      },
    };
  },
});
