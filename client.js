/**
 * dsh-shiori-bridge · client 半端
 *
 * 一个侧栏图标 + 一整页面板（形状照「归档会话」那种）。
 * 数据全部来自 Host 的 /__bridge/panel，和 bridge_roster 读同一份 roster.json。
 *
 * 客户端能用的服务很少（layout / slots / sessions / locale / theme / timer），
 * 没有「列全部会话」也没有「读文件」，所以数据必须由 Host 供。
 */

window.__ModuleLoader__.load({
  id: 'dsh-shiori-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const API = '/__bridge/panel';

    async function getPanel(fresh = false) {
      const res = await fetch(API + (fresh ? '?fresh=1' : ''), { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }

    async function postPanel(body) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try {
          const j = await res.json();
          if (j && j.error) msg = j.error;
        } catch {
          /* 非 JSON 错误体就算了 */
        }
        throw new Error(msg);
      }
      return res.json();
    }

    // ── 侧栏图标：默认图（与 512px icon.jpg 同源，内嵌 96px 版） ─────────────
    const BRIDGE_ICON = 'data:image/jpeg;base64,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';

    function BridgeIcon() {
      return h('img', {
        src: BRIDGE_ICON,
        width: 18,
        height: 18,
        alt: '会话桥',
        'aria-hidden': true,
        draggable: false,
        style: { display: 'block', borderRadius: 4, objectFit: 'cover' },
      });
    }

    // ── 主面板 ──────────────────────────────────────────────────
    function BridgePanel() {
      const [data, setData] = useState(null);
      const [err, setErr] = useState('');
      const [busy, setBusy] = useState('');
      const [q, setQ] = useState('');

      const load = useCallback(async (fresh = false) => {
        try {
          setData(await getPanel(fresh));
          setErr('');
        } catch (e) {
          setErr(String((e && e.message) || e));
        }
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      const flip = useCallback(async (session) => {
        const next = !session.inRoster;

        // ① 先本地翻转 —— 立刻亮，不等服务器。
        //    原来要等 POST 回来再整页重拉（80 个会话 + 批量标题），
        //    所以点一下要等好几秒才变色。
        setData((prev) => {
          if (!prev) return prev;
          return Object.assign({}, prev, {
            sessions: prev.sessions.map((s) =>
              s.id === session.id ? Object.assign({}, s, { inRoster: next }) : s,
            ),
          });
        });
        setErr('');

        // ② 再后台提交；失败就翻回去，不装作成功
        try {
          await postPanel({
            action: next ? 'add' : 'remove',
            sessionId: session.id,
          });
        } catch (e) {
          setData((prev) => {
            if (!prev) return prev;
            return Object.assign({}, prev, {
              sessions: prev.sessions.map((s) =>
                s.id === session.id ? Object.assign({}, s, { inRoster: !next }) : s,
              ),
            });
          });
          setErr(String((e && e.message) || e));
        }
      }, []);

      const sessions = Array.isArray(data && data.sessions) ? data.sessions : [];
      const needle = q.trim().toLowerCase();
      const shown = needle
        ? sessions.filter(
            (s) =>
              (s.title || '').toLowerCase().includes(needle) || s.id.includes(needle),
          )
        : sessions;
      const picked = sessions.filter((s) => s.inRoster).length;

      // 样式：容器与控件一律继承主题，不写死前景色
      const S = {
        page: {
          // main 的容器限高且自己不滚，所以滚动必须由这一层负责；
          // 只写 overflow 不写高度的话，% 高度落空，照样滚不动。
          height: '100%',
          maxHeight: '100%',
          boxSizing: 'border-box',
          overflowY: 'auto',
          padding: '28px 36px 64px',
          maxWidth: 880,
          margin: '0 auto',
          color: 'inherit',
          font: 'inherit',
        },
        h1: { fontSize: 22, fontWeight: 600, margin: '0 0 8px', letterSpacing: '.02em' },
        sub: { fontSize: 13, opacity: 0.6, margin: '0 0 22px', lineHeight: 1.75 },
        bar: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 18, flexWrap: 'wrap' },
        input: {
          flex: '1 1 220px',
          minWidth: 150,
          padding: '8px 12px',
          borderRadius: 8,
          border: '1px solid rgba(127,127,127,.35)',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          outline: 'none',
        },
        btn: {
          padding: '8px 14px',
          borderRadius: 8,
          border: '1px solid rgba(127,127,127,.35)',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          cursor: 'pointer',
        },
        row: {
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '11px 14px',
          borderRadius: 10,
          border: '1px solid rgba(127,127,127,.2)',
          marginBottom: 8,
          cursor: 'pointer',
          transition: 'border-color .15s ease, background .15s ease',
        },
        rowOn: {
          borderColor: 'rgba(111,214,232,.75)',
          background: 'rgba(111,214,232,.08)',
        },
        box: {
          width: 16,
          height: 16,
          flex: '0 0 auto',
          borderRadius: 4,
          border: '1.5px solid rgba(127,127,127,.6)',
          display: 'grid',
          placeItems: 'center',
        },
        boxOn: { background: 'currentColor', borderColor: 'currentColor' },
        title: {
          fontSize: 14,
          flex: '1 1 auto',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
        meta: { fontSize: 11.5, opacity: 0.55, flex: '0 0 auto' },
        foot: { fontSize: 12, opacity: 0.6, marginTop: 18, lineHeight: 1.8 },
        err: { fontSize: 13, color: '#e06666', marginBottom: 14 },
        empty: { fontSize: 13, opacity: 0.55, padding: '18px 4px' },
      };

      return h(
        'div',
        { style: S.page },
        h('h1', { style: S.h1 }, '会话桥'),
        h(
          'p',
          { style: S.sub },
          '勾上的会话，归这个主脑调用。名单按会话 id 存——改名不会掉。',
          h('br'),
          '这一页和模型用的是同一份账。',
        ),
        err ? h('div', { style: S.err }, err) : null,
        h(
          'div',
          { style: S.bar },
          h('input', {
            style: S.input,
            placeholder: '搜标题或 id',
            value: q,
            onChange: (e) => setQ(e.currentTarget.value),
          }),
          h('button', { style: S.btn, onClick: () => void load(true) }, '刷新'),
        ),
        data ? null : h('div', { style: S.empty }, '读取中…'),
        data && data.error ? h('div', { style: S.err }, '读取出错：' + data.error) : null,
        data && shown.length === 0 && !data.error ? h('div', { style: S.empty }, '没有匹配的会话。') : null,
        shown.map((s) =>
          h(
            'div',
            {
              key: s.id,
              style: s.inRoster ? Object.assign({}, S.row, S.rowOn) : S.row,
              onClick: () => {
                void flip(s);
              },
              title: s.id,
            },
            h(
              'div',
              { style: s.inRoster ? Object.assign({}, S.box, S.boxOn) : S.box },
              s.inRoster
                ? h(
                    'svg',
                    { viewBox: '0 0 12 12', width: 10, height: 10, 'aria-hidden': true },
                    h('path', {
                      d: 'M2 6.2 L4.6 8.8 L10 3.2',
                      fill: 'none',
                      stroke: '#0b1a2a',
                      strokeWidth: 2,
                      strokeLinecap: 'round',
                    }),
                  )
                : null,
            ),
            h('div', { style: S.title }, s.title || s.id),
            h('div', { style: S.meta }, s.live ? '醒' : '睡'),
          ),
        ),
        h(
          'div',
          { style: S.foot },
          `共 ${sessions.length} 个会话，已选 ${picked} 个。`,
          data && data.file ? h('div', null, '名单文件：' + data.file) : null,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'bridge-panel',
              order: 55,
              label: '会话桥',
            },
            BridgeIcon,
          ),
        );

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: 'bridge-panel',
            },
            BridgePanel,
          ),
        );
      },
    };
  },
});
