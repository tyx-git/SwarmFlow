/**
 * SwarmFlow logo v4 — Prompt（终端提示符 + 光标）
 *
 * Coding 的最小符号：一个 `>` 提示符，后面跟一枚正在等待输入的光标块。
 *   提示符 `>`：M34 40 L62 64 L34 88，笔画 12，尖角（miter）、平头端点 → 墨黑 #0A0B0E
 *   光标块：x=78 y=80 w=20 h=12，直角                              → 深香槟金 #A5813F
 *   底：白色圆角（rx=30），带 12% 墨黑细描边
 * 只保留这一个版本（白底）。
 */
(function () {
  'use strict';

  var COLOR = { ink: '#0A0B0E', gold: '#A5813F', white: '#FFFFFF' };
  var G = {
    chevron: 'M34 40L62 64L34 88',
    stroke: 12,
    cursor: { x: 78, y: 80, w: 20, h: 12 },
    tileRadius: 30
  };

  /**
   * @param {Object} [o]
   * @param {boolean} [o.guides=false] 叠加构图辅助线
   */
  function build(o) {
    o = o || {};
    var c = G.cursor;
    var s = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" role="img" aria-label="SwarmFlow">' +
            '<rect width="128" height="128" rx="' + G.tileRadius + '" fill="' + COLOR.white + '"/>' +
            '<rect x=".5" y=".5" width="127" height="127" rx="' + (G.tileRadius - 0.5) +
            '" fill="none" stroke="' + COLOR.ink + '" stroke-opacity=".12"/>' +
            '<path class="sf-prompt" d="' + G.chevron + '" fill="none" stroke="' + COLOR.ink +
            '" stroke-width="' + G.stroke + '" stroke-linejoin="miter" stroke-miterlimit="10"/>' +
            '<rect class="sf-cursor" x="' + c.x + '" y="' + c.y + '" width="' + c.w + '" height="' + c.h +
            '" fill="' + COLOR.gold + '"/>';
    if (o.guides) {
      s += '<g fill="none" stroke="' + COLOR.gold + '" stroke-opacity=".7" stroke-width=".6" stroke-dasharray="2 2">' +
           '<path d="M64 8V120M8 64H120M8 40H120M8 92H120M34 8V120M98 8V120"/>' +
           '<rect x="28" y="34" width="72" height="64"/></g>' +
           '<circle cx="62" cy="64" r="1.8" fill="' + COLOR.gold + '"/>';
    }
    return s + '</svg>';
  }

  function mount() {
    document.querySelectorAll('[data-logo]').forEach(function (el) {
      el.innerHTML = build({ guides: el.hasAttribute('data-guides') });
    });
  }

  function save(name, blob) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function bind() {
    var btn = document.querySelector('[data-export-svg]');
    if (!btn) return;
    btn.addEventListener('click', function () {
      save('swarmflow-white.svg', new Blob([build()], { type: 'image/svg+xml' }));
    });
  }

  window.SwarmFlowLogo = { build: build, color: COLOR, geometry: G };

  function init() {
    mount();
    bind();
    var icon = document.querySelector('link[rel="icon"]');
    if (icon) icon.href = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(build());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
