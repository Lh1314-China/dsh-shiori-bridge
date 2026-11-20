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

    // ── 侧栏图标：一座桥 ─────────────────────────────────────────
    function BridgeIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: 18,
          height: 18,
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', {
          d: 'M3 16 Q12 5 21 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          opacity: 0.9,
        }),
        h('circle', { cx: 3, cy: 16, r: 2, fill: 'currentColor' }),
        h('circle', { cx: 21, cy: 16, r: 2, fill: 'currentColor' }),
        h('circle', { cx: 12, cy: 9, r: 1.4, fill: 'currentColor' }),
      );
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
        h('h1', { style: S.h1 }, '汐儿的桥'),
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
              label: '汐儿的桥',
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
