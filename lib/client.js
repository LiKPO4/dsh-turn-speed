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
    };
    const en = {
      'speed.pill': '{tps} tok/s',
      'speed.from': 'from {model}',
      'speed.title': 'Turn decode speed',
      'speed.detail': '{tokens} tok output · {seconds} s decoding',
      'speed.liveTitle': 'Live decode speed of the open turn (estimate; exact once steps settle)',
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
      const chatSeat = useChat ?? ((fn) => fn({}));
      const projectionSeat = useProjection ?? (() => null);
      const projection = readProjection(projectionSeat('turnSpeed'));
      const snapshot = chatSeat((s) => s);
      const slice = React.useMemo(() => readChatSlice(snapshot), [snapshot]);
      const nodes = slice.nodes;
      const partial = slice.partial;
      const open = projection.open;
      // Stay visible for the whole open turn: the host's settled open-turn
      // totals are already a valid reading between steps, where no partial
      // stream exists to extend.
      const active = open !== null;
      const windowStartAt = useStreamingWindow(partial, open?.turn);
      const now = useTick(active);

      const speed = active
        ? liveSpeed(open, partial, nodes, windowStartAt, now)
        : null;
      if (speed === null) return null;
      return h('span', {
        'data-composer-turn-speed': open.turn,
        'data-turn-speed-ms': open.decodeMs,
        'data-turn-speed-tokens': open.decodeTokens,
        title: t('speed.liveTitle'),
        style: pillStyle(dockColor, true),
      }, boltIcon, t('speed.pill', { tps: formatTps(speed) }));
    }

    /** Browser services this module injects: slots for the two UI entries, locale for the dictionaries. */
    const inject = ['slots', 'locale'];

    return {
      inject,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'turn-speed: dictionaries');
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'turn-speed',
          order: 20,
          locale: NS,
        }, TurnSpeedPill));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'turn-speed-live',
          order: 20,
          locale: NS,
        }, LiveSpeedPill));
      },
    };
  },
});
