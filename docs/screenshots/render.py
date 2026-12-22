#!/usr/bin/env python3
"""Regenerate README screenshots.

Loads the real ui/agprof-ui.js into a mock "Settings -> Account" page with a
stubbed fetch() (no daemon, no keyring, placeholder emails only), then captures
each UI state as a PNG next to this script.

Usage:  python3 docs/screenshots/render.py      (needs `pip install playwright`)
"""
import json
import pathlib

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
UI_JS = (HERE.parent.parent / "ui" / "agprof-ui.js").read_text(encoding="utf-8")

CURRENT = "alice@example.com"
ACCOUNTS = [
    {"email": CURRENT, "savedAt": 1797656400000, "size": 1832, "current": True},
    {"email": "work@example.com", "savedAt": 1797829200000, "size": 1840, "current": False},
    {"email": "research@example.com", "savedAt": 1797915600000, "size": 1827, "current": False},
]

HOST_HTML = r"""<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>
:root{--bg:#1e1f22;--panel:#26272b;--border:#3a3b40;--fg:#e6e6e8;--muted:#9a9ba1;--muted-bg:#34353a;--accent:#8ab4f8}
*{box-sizing:border-box}
body{margin:0;background:#111214;color:var(--fg);font:14px/1.45 "Inter","Noto Sans CJK SC","Noto Sans SC",system-ui,sans-serif}
.win{width:960px;height:620px;margin:20px;background:var(--bg);border:1px solid var(--border);border-radius:14px;display:flex;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.5)}
.side{width:200px;background:var(--panel);border-right:1px solid var(--border);padding:16px 10px}
.side .t{font-size:12px;color:var(--muted);padding:4px 10px 10px}
.side div.i{padding:7px 10px;border-radius:8px;color:var(--muted);margin-bottom:2px}
.side div.i.on{background:var(--muted-bg);color:var(--fg)}
.main{flex:1;padding:24px 32px;overflow:auto}
#content{display:flex;flex-direction:column;gap:24px;max-width:640px}
h2{margin:0 0 4px;font-size:20px;font-weight:600}
h3{font-size:14px}
button{color:var(--fg);font:inherit}
.avatar{width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,#8ab4f8,#c58af9);display:flex;align-items:center;justify-content:center;font-weight:600;color:#111}
/* tailwind subset used by agprof-ui.js and the host page */
.space-y-2>*+*{margin-top:.5rem}.flex{display:flex}.flex-col{flex-direction:column}.flex-1{flex:1 1 0%}
.gap-0\.5{gap:.125rem}.gap-1{gap:.25rem}.gap-1\.5{gap:.375rem}.gap-2{gap:.5rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}
.items-center{align-items:center}.justify-between{justify-content:space-between}.justify-end{justify-content:flex-end}
.m-0{margin:0}.font-medium{font-weight:500}.px-2{padding-left:.5rem;padding-right:.5rem}.px-3{padding-left:.75rem;padding-right:.75rem}
.py-1{padding-top:.25rem;padding-bottom:.25rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}.py-3{padding-top:.75rem;padding-bottom:.75rem}
.rounded{border-radius:.375rem}.rounded-xl{border-radius:.75rem}.border{border:1px solid}.border-border{border-color:var(--border)}
.bg-transparent{background:transparent}.bg-muted{background:var(--muted-bg)}.text-sm{font-size:13px}.text-xs{font-size:12px}
.text-muted-foreground{color:var(--muted)}.cursor-pointer{cursor:pointer}.shrink-0{flex-shrink:0}.overflow-hidden{overflow:hidden}
.divide-y>*+*{border-top:1px solid var(--border)}.w-full{width:100%}
</style></head><body>
<div class="win">
  <div class="side"><div class="t">设置</div>
    <div class="i">常规</div><div class="i on">账户</div><div class="i">模型</div><div class="i">插件</div><div class="i">外观</div><div class="i">快捷键</div>
  </div>
  <div class="main"><div id="content">
    <div><h2>账户</h2><div class="text-sm text-muted-foreground">管理登录到 Antigravity 的 Google 账号</div></div>
    <div class="space-y-2" id="host-account">
      <h3 class="m-0 font-medium">已登录</h3>
      <div class="agy-card rounded-xl border border-border overflow-hidden">
        <div class="py-3 px-3 flex items-center gap-3">
          <div class="avatar">A</div>
          <div class="flex-1 flex flex-col"><span>Alice</span><span class="text-sm text-muted-foreground">__CURRENT__</span></div>
          <button class="px-2 py-1 rounded border border-border bg-transparent text-sm">退出登录</button>
        </div>
      </div>
    </div>
  </div></div>
</div></body></html>"""

STUB = """
window.__AGPROF__ = { daemonUrl: 'http://127.0.0.1:47831', token: 'demo' };
window.__MOCK__ = __DATA__;
window.fetch = function () {
  var body = { ok: true, current: window.__MOCK__.current, accounts: window.__MOCK__.accounts };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
};
"""


def shot(page, name, full=False):
    path = HERE / f"{name}.png"
    if full:
        page.locator(".win").screenshot(path=str(path))
    else:
        box = page.locator("#agprof-switch").bounding_box()
        pad = 20
        page.screenshot(path=str(path), clip={
            "x": box["x"] - pad, "y": box["y"] - pad,
            "width": box["width"] + 2 * pad, "height": box["height"] + 2 * pad})
    print("wrote", path.relative_to(HERE.parent.parent))


def open_page(browser, accounts):
    page = browser.new_page(viewport={"width": 1000, "height": 660}, device_scale_factor=2)
    page.set_content(HOST_HTML.replace("__CURRENT__", CURRENT))
    page.add_script_tag(content=STUB.replace("__DATA__", json.dumps({"current": CURRENT, "accounts": accounts})))
    page.add_script_tag(content=UI_JS)
    page.wait_for_selector("#agprof-switch")
    page.wait_for_function("window.__AGPROF_UI__ && window.__AGPROF_UI__.state.accounts !== null")
    return page


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()

        page = open_page(browser, ACCOUNTS)
        shot(page, "accounts", full=True)

        page.evaluate("""() => { const s = window.__AGPROF_UI__.state;
            s.confirm = 'work@example.com'; window.__AGPROF_UI__.render(); }""")
        shot(page, "confirm")

        page.evaluate("""() => { const s = window.__AGPROF_UI__.state;
            s.confirm = null; s.busy = true;
            s.message = '已写入 work@example.com 的令牌，正在重启 Antigravity…';
            window.__AGPROF_UI__.render(); }""")
        shot(page, "switching")
        page.close()

        page = open_page(browser, [])
        shot(page, "empty")
        browser.close()


if __name__ == "__main__":
    main()
