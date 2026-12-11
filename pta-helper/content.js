/* PTA 刷题助手 - content script
 * 作用：
 *   1) 把代码逐字写入页面上的代码编辑器（CodeMirror5/6、Monaco、Ace、原生 textarea），
 *      走编辑器自己的 API，不产生 paste 事件，所以能绕过"禁止粘贴"。
 *   2) 扫描页面上的单选题，点字母即选中；可选调用 DeepSeek 判断答案。
 *   3) 面板用 Shadow DOM 隔离，避免被页面样式/全局快捷键影响。
 */
(() => {
  'use strict';
  if (window.__PTA_HELPER_ACTIVE__) return;
  window.__PTA_HELPER_ACTIVE__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const DEFAULTS = {
    apiKey: '',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com',
    mode: 'human',
    delay: 20,
    chunk: 1,
    draft: ''
  };

  /* ============================================================
   * 1. 编辑器适配层
   * ============================================================ */
  const Editor = (() => {
    let lastRoot = null;

    // 记录用户最后点过的编辑器，多题页面里优先操作它
    document.addEventListener(
      'pointerdown',
      (e) => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        const root = t.closest(
          '.CodeMirror, .cm-editor, .monaco-editor, .ace_editor, textarea, [contenteditable="true"]'
        );
        if (root) lastRoot = root;
      },
      true
    );

    const area = (n) => {
      const r = n.getBoundingClientRect();
      return r.width * r.height;
    };

    const pickBiggest = (nodes) =>
      nodes
        .filter((n) => n && n.isConnected && area(n) > 1500)
        .sort((a, b) => area(b) - area(a))[0] || null;

    function fromRoot(root) {
      if (!root) return null;

      // 根节点本身就命中的情况（多编辑器页面里"最后点过的那个"）
      if (root.classList) {
        if (root.classList.contains('CodeMirror') && root.CodeMirror) {
          return { kind: 'cm5', api: root.CodeMirror, root };
        }
        if (root.classList.contains('cm-content') && root.cmView && root.cmView.view) {
          return { kind: 'cm6', api: root.cmView.view, root };
        }
        if (root.classList.contains('ace_editor') && window.ace && window.ace.edit) {
          return { kind: 'ace', api: window.ace.edit(root), root };
        }
        if (root.classList.contains('monaco-editor') && window.monaco && window.monaco.editor) {
          const list = window.monaco.editor.getEditors ? window.monaco.editor.getEditors() : [];
          const hit =
            list.find((x) => {
              try {
                const d = x.getDomNode && x.getDomNode();
                return d && (d === root || root.contains(d));
              } catch (_) {
                return false;
              }
            }) || list[0];
          if (hit) return { kind: 'monaco', api: hit, root };
        }
      }
      if (root.tagName === 'TEXTAREA' || (root.getAttribute && root.getAttribute('contenteditable') === 'true')) {
        return { kind: 'dom', api: root, root };
      }

      // CodeMirror 5
      if (root.classList && root.classList.contains('CodeMirror') && root.CodeMirror) {
        return { kind: 'cm5', api: root.CodeMirror, root };
      }
      const cm5 = pickBiggest([...root.querySelectorAll('.CodeMirror')].filter((n) => n.CodeMirror));
      if (cm5) return { kind: 'cm5', api: cm5.CodeMirror, root: cm5 };

      // CodeMirror 6
      const cm6 = pickBiggest(
        [...root.querySelectorAll('.cm-editor .cm-content')].filter((n) => n.cmView && n.cmView.view)
      );
      if (cm6) return { kind: 'cm6', api: cm6.cmView.view, root: cm6 };
      if (root.classList && root.classList.contains('cm-content') && root.cmView && root.cmView.view) {
        return { kind: 'cm6', api: root.cmView.view, root };
      }

      // Monaco
      try {
        const node = pickBiggest([...root.querySelectorAll('.monaco-editor')]);
        if (node && window.monaco && window.monaco.editor) {
          const eds = window.monaco.editor.getEditors ? window.monaco.editor.getEditors() : [];
          const ed =
            eds.find((x) => {
              try {
                const d = x.getDomNode && x.getDomNode();
                return d && (d === node || node.contains(d) || d.contains(node));
              } catch (_) {
                return false;
              }
            }) || eds[0];
          if (ed) return { kind: 'monaco', api: ed, root: node };
        }
      } catch (_) {}

      // Ace
      const aceEl = pickBiggest([...root.querySelectorAll('.ace_editor')]);
      if (aceEl && window.ace && window.ace.edit) {
        return { kind: 'ace', api: window.ace.edit(aceEl), root: aceEl };
      }

      // 原生 textarea / contenteditable
      const ta = pickBiggest(
        [...root.querySelectorAll('textarea, [contenteditable="true"]')].filter((n) => area(n) > 3000)
      );
      if (ta) return { kind: 'dom', api: ta, root: ta };

      return null;
    }

    function detect() {
      if (lastRoot && lastRoot.isConnected) {
        const hit = fromRoot(lastRoot);
        if (hit) return hit;
      }
      return fromRoot(document);
    }

    const LABEL = { cm5: 'CodeMirror 5', cm6: 'CodeMirror 6', monaco: 'Monaco', ace: 'Ace', dom: '原生文本框' };

    function read() {
      const d = detect();
      if (!d) return '';
      try {
        switch (d.kind) {
          case 'cm5':
            return d.api.getValue();
          case 'cm6':
            return d.api.state.doc.toString();
          case 'monaco': {
            const m = d.api.getModel();
            return m ? m.getValue() : '';
          }
          case 'ace':
            return d.api.getValue();
          case 'dom':
            return d.api.isContentEditable ? d.api.innerText : d.api.value;
        }
      } catch (e) {
        console.warn('[刷题助手] 读取失败', e);
      }
      return '';
    }

    function clear(d) {
      switch (d.kind) {
        case 'cm5':
          d.api.setValue('');
          d.api.focus();
          d.api.setCursor({ line: 0, ch: 0 });
          break;
        case 'cm6':
          d.api.dispatch({ changes: { from: 0, to: d.api.state.doc.length, insert: '' } });
          d.api.focus();
          break;
        case 'monaco': {
          const m = d.api.getModel();
          if (m) m.setValue('');
          d.api.focus();
          break;
        }
        case 'ace':
          d.api.setValue('');
          d.api.focus();
          break;
        case 'dom': {
          const el = d.api;
          el.focus();
          if (el.isContentEditable) {
            document.execCommand('selectAll');
            document.execCommand('delete');
          } else {
            setNativeValue(el, '');
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
          break;
        }
      }
    }

    // React 受控组件必须用原型上的原生 setter，否则 onchange 会被去重
    function setNativeValue(el, value) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
    }

    function setInstant(code) {
      const d = detect();
      if (!d) throw new Error('没找到代码编辑器，请先用鼠标点一下代码区再试');
      switch (d.kind) {
        case 'cm5':
          d.api.setValue(code);
          d.api.focus();
          d.api.setCursor(d.api.posFromIndex(code.length));
          break;
        case 'cm6':
          d.api.focus();
          d.api.dispatch({
            changes: { from: 0, to: d.api.state.doc.length, insert: code },
            selection: { anchor: code.length },
            scrollIntoView: true
          });
          break;
        case 'monaco': {
          const m = d.api.getModel();
          if (!m) throw new Error('Monaco 模型还没就绪，稍等再试');
          m.setValue(code);
          d.api.focus();
          break;
        }
        case 'ace':
          d.api.setValue(code);
          d.api.focus();
          break;
        case 'dom': {
          const el = d.api;
          el.focus();
          if (el.isContentEditable) {
            const sel = window.getSelection();
            sel.selectAllChildren(el);
            sel.collapseToEnd();
            document.execCommand('insertText', false, code);
          } else {
            setNativeValue(el, '');
            el.setSelectionRange(0, 0);
            document.execCommand('insertText', false, code);
            if (el.value !== code) {
              setNativeValue(el, code);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
          break;
        }
      }
    }

    async function typeHuman(code, opt, onProgress) {
      const d = detect();
      if (!d) throw new Error('没找到代码编辑器，请先用鼠标点一下代码区再试');

      const chunkSize = Math.min(20, Math.max(1, Number(opt.chunk) || 1));
      const baseDelay = Math.max(0, Number(opt.delay) || 0);
      const jitter = () => baseDelay * (0.6 + Math.random() * 0.8);
      const total = code.length;
      let done = 0;
      const tick = async () => {
        done += chunkSize;
        if (onProgress) onProgress(Math.min(total, done), total);
        await sleep(jitter());
      };

      clear(d);

      if (d.kind === 'cm5') {
        const cm = d.api;
        cm.focus();
        let line = 0;
        let ch = 0;
        let i = 0;
        while (i < code.length) {
          const piece = code.slice(i, i + chunkSize);
          cm.replaceRange(piece, { line, ch });
          const parts = piece.split('\n');
          if (parts.length === 1) ch += piece.length;
          else {
            line += parts.length - 1;
            ch = parts[parts.length - 1].length;
          }
          i += piece.length;
          cm.setCursor({ line, ch });
          cm.scrollIntoView({ line, ch });
          await tick();
        }
        return total;
      }

      if (d.kind === 'cm6') {
        const view = d.api;
        view.focus();
        let i = 0;
        while (i < code.length) {
          const piece = code.slice(i, i + chunkSize);
          const len = view.state.doc.length;
          view.dispatch({
            changes: { from: len, insert: piece },
            selection: { anchor: len + piece.length },
            scrollIntoView: true
          });
          i += piece.length;
          await tick();
        }
        return total;
      }

      if (d.kind === 'monaco') {
        const ed = d.api;
        if (!ed.getModel()) throw new Error('Monaco 模型还没就绪，稍等再试');
        const MRange = (window.monaco && window.monaco.Range) || null;
        if (!MRange) throw new Error('拿不到 monaco.Range，改用"瞬间写入"模式');
        ed.focus();
        let i = 0;
        while (i < code.length) {
          const piece = code.slice(i, i + chunkSize);
          const model = ed.getModel();
          const pos = model.getPositionAt(model.getValueLength());
          ed.executeEdits('pta-helper', [
            {
              range: new MRange(pos.lineNumber, pos.column, pos.lineNumber, pos.column),
              text: piece,
              forceMoveMarkers: true
            }
          ]);
          const pos2 = model.getPositionAt(model.getValueLength());
          ed.setPosition(pos2);
          if (ed.revealPositionInCenterIfOutsideViewport) ed.revealPositionInCenterIfOutsideViewport(pos2);
          i += piece.length;
          await tick();
        }
        return total;
      }

      if (d.kind === 'ace') {
        const ed = d.api;
        ed.focus();
        let i = 0;
        while (i < code.length) {
          const piece = code.slice(i, i + chunkSize);
          ed.insert(piece);
          ed.clearSelection();
          i += piece.length;
          await tick();
        }
        return total;
      }

      // 原生 textarea / contenteditable
      const el = d.api;
      el.focus();
      let i = 0;
      while (i < code.length) {
        const piece = code.slice(i, i + chunkSize);
        if (el.isContentEditable) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        } else {
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
        document.execCommand('insertText', false, piece);
        i += piece.length;
        await tick();
      }
      return total;
    }

    function info() {
      const d = detect();
      if (!d) return { ok: false, label: '未检测到编辑器（点一下代码区再试）' };
      return { ok: true, kind: d.kind, label: LABEL[d.kind] || d.kind };
    }

    return { detect, read, clear, setInstant, typeHuman, info };
  })();

  /* ============================================================
   * 2. 单选题
   * ============================================================ */
  const Choice = (() => {
    function blockOf(radio) {
      let el = radio.parentElement;
      let depth = 0;
      while (el && depth++ < 12) {
        const rs = el.querySelectorAll('input[type="radio"]');
        if (rs.length >= 2) {
          const txt = (el.innerText || '').trim();
          if (txt.length > 8) return el;
        }
        el = el.parentElement;
      }
      return null;
    }

    const norm = (s) => (s || '').replace(/[\s\u00a0]+/g, ' ').trim();

    function labelOf(radio) {
      return radio.closest('label') || radio.parentElement || radio;
    }

    function letterOf(radio) {
      const t = norm(labelOf(radio).innerText);
      const m = t.match(/^([A-H])[\s.、．:：)）]/);
      if (m) return m[1];
      return '';
    }

    function scan() {
      const out = [];
      const seen = new Set();
      document.querySelectorAll('input[type="radio"]').forEach((r) => {
        const b = blockOf(r);
        if (!b || seen.has(b)) return;
        seen.add(b);
        const radios = [...b.querySelectorAll('input[type="radio"]')];

        // 题干：向上找明显比选项块更长的容器
        const bLen = norm(b.innerText).length;
        let stem = '';
        let p = b.parentElement;
        let d = 0;
        while (p && d++ < 4) {
          const t = norm(p.innerText);
          if (t.length > bLen + 12) {
            stem = t;
            break;
          }
          p = p.parentElement;
        }
        if (!stem) stem = norm(b.innerText);

        out.push({
          el: b,
          radios,
          stem,
          options: radios.map((r2) => ({
            letter: letterOf(r2),
            text: norm(labelOf(r2).innerText),
            radio: r2
          }))
        });
      });
      return out;
    }

    function select(radio) {
      if (!radio) return false;
      try {
        radio.scrollIntoView({ block: 'center' });
      } catch (_) {}
      if (radio.checked) return true;
      radio.click();
      if (!radio.checked) {
        const lb = radio.closest('label') || radio.parentElement;
        if (lb) lb.click();
      }
      return radio.checked;
    }

    return { scan, select };
  })();

  /* ============================================================
   * 3. 后台通信 / DeepSeek
   * ============================================================ */
  function sendToBackground(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(msg, (res) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (!res) return reject(new Error('后台无响应'));
        if (res.error) return reject(new Error(res.error));
        resolve(res.data);
      });
    });
  }

  function parseAnswerLetter(raw, opts) {
    let m = raw.match(/"answer"\s*:\s*"([A-H])"/i);
    let letter = m ? m[1].toUpperCase() : '';
    if (!letter) {
      m = raw.match(/(?:答案|正确选项|应选)\D{0,6}([A-H])\b/);
      if (m) letter = m[1].toUpperCase();
    }
    if (!letter) {
      m = raw.match(/\b([A-H])\b/);
      if (m) letter = m[1].toUpperCase();
    }
    if (!letter) return null;
    const idx = opts.findIndex((o) => o.letter === letter);
    if (idx >= 0) return idx;
    const n = letter.charCodeAt(0) - 65;
    return n >= 0 && n < opts.length ? n : null;
  }

  /* ============================================================
   * 4. 界面（Shadow DOM）
   * ============================================================ */
  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; margin: 0; padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  .panel { background: #fff; border: 1px solid #d9dee7; border-radius: 12px;
           box-shadow: 0 12px 34px rgba(16,24,40,.18); overflow: hidden;
           font-size: 13px; color: #1f2937; }
  .hdr { display: flex; align-items: center; gap: 8px; padding: 9px 10px;
         background: linear-gradient(180deg,#f8fafd,#eef2f8);
         border-bottom: 1px solid #e5e9f0; cursor: move; user-select: none; }
  .hdr b { font-size: 12.5px; font-weight: 600; letter-spacing: .2px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e;
         box-shadow: 0 0 0 3px rgba(34,197,94,.15); flex: none; }
  .st { margin-left: auto; font-size: 11px; color: #6b7280; max-width: 160px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini { border: none; background: transparent; font-size: 17px; line-height: 1;
          color: #9aa4b2; cursor: pointer; padding: 2px 7px; border-radius: 6px; }
  .mini:hover { background: #e5e9f0; color: #374151; }
  .tabs { display: flex; gap: 2px; padding: 6px 8px 0; border-bottom: 1px solid #eef1f6; }
  .tab { border: none; background: transparent; padding: 6px 11px; border-radius: 8px 8px 0 0;
         font-size: 12px; color: #5b6472; cursor: pointer; }
  .tab.on { background: #eef4ff; color: #1d4ed8; font-weight: 600; }
  .views { padding: 10px; max-height: 62vh; overflow: auto; }
  .view { display: none; }
  .view.on { display: block; }
  textarea#codeBox { width: 100%; height: 156px; resize: vertical; padding: 8px 9px;
      border: 1px solid #dfe4ec; border-radius: 8px; background: #fcfdff;
      font-family: Consolas, "Cascadia Mono", "Courier New", monospace;
      font-size: 12px; line-height: 1.55; color: #111827; outline: none; }
  textarea#codeBox:focus { border-color: #8ab4f8; box-shadow: 0 0 0 3px rgba(59,130,246,.12); }
  .row { display: flex; align-items: center; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
  select, input[type=number], input[type=text], input[type=password] {
      border: 1px solid #dfe4ec; border-radius: 6px; padding: 4px 6px; font-size: 12px;
      background: #fff; color: #111827; outline: none; }
  input[type=number] { width: 54px; }
  .sp { font-size: 11px; color: #6b7280; display: flex; align-items: center; gap: 4px; }
  button { font-size: 12px; border-radius: 7px; border: 1px solid #dfe4ec; background: #fff;
           color: #374151; padding: 5px 10px; cursor: pointer; transition: .12s; }
  button:hover { background: #f5f7fa; }
  button.pri { background: #2563eb; border-color: #2563eb; color: #fff; font-weight: 600; }
  button.pri:hover { background: #1d4ed8; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .hint { margin-top: 8px; font-size: 11px; color: #8a93a3; line-height: 1.6; }
  .hint code { background: #f1f4f9; padding: 1px 4px; border-radius: 3px; font-size: 10.5px; }
  .list { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
  .empty { font-size: 12px; color: #9aa4b2; text-align: center; padding: 16px 0; }
  .q { border: 1px solid #e8ecf3; border-radius: 8px; padding: 8px 9px; background: #fbfcfe; }
  .qt { font-size: 11.5px; color: #4b5563; line-height: 1.55; max-height: 62px; overflow: hidden; }
  .qh { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
  .qn { font-size: 11px; font-weight: 700; color: #1d4ed8; }
  .aitag { margin-left: auto; font-size: 10.5px; color: #7c3aed; }
  .opts { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
  .opt { padding: 3px 11px; font-weight: 700; font-size: 12px; }
  .opt.sel { background: #dcfce7; border-color: #86efac; color: #166534; }
  .opt.ai { box-shadow: 0 0 0 2px rgba(124,58,237,.28); }
  .prog { height: 3px; border-radius: 2px; background: #eef1f6; margin-top: 8px; overflow: hidden; }
  .prog i { display: block; height: 100%; width: 0; background: #2563eb; transition: width .12s linear; }
  .kv { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }
  .kv label { font-size: 11px; color: #6b7280; }
  .kv input { width: 100%; }
  `;

  const HTML = `
  <div class="panel">
    <div class="hdr" id="drag">
      <span class="dot"></span><b>PTA 刷题助手</b>
      <span class="st" id="status">就绪</span>
      <button class="mini" id="btnClose" title="关闭面板">×</button>
    </div>
    <div class="tabs">
      <button class="tab on" data-view="code">代码</button>
      <button class="tab" data-view="choice">选择题</button>
      <button class="tab" data-view="cfg">设置</button>
    </div>
    <div class="views">
      <div class="view on" data-view="code">
        <textarea id="codeBox" spellcheck="false" placeholder="把你的代码粘贴到这里（这个框能正常粘贴）
然后点下面的&#12300;敲进编辑器&#12301;"></textarea>
        <div class="prog"><i id="bar"></i></div>
        <div class="row">
          <select id="mode">
            <option value="human">拟人逐字输入</option>
            <option value="instant">瞬间写入</option>
          </select>
          <label class="sp">间隔<input id="delay" type="number" min="0" max="500" step="5">ms</label>
          <label class="sp">每击<input id="chunk" type="number" min="1" max="20" step="1">字</label>
        </div>
        <div class="row">
          <button class="pri" id="btnType">敲进编辑器</button>
          <button id="btnPaste">读剪贴板</button>
          <button id="btnRead">读当前代码</button>
          <button id="btnClear">清空</button>
        </div>
        <div class="hint" id="editorInfo">检测中…</div>
      </div>

      <div class="view" data-view="choice">
        <div class="row">
          <button class="pri" id="btnScan">扫描本页选择题</button>
          <button id="btnAIAll">AI 全部作答</button>
        </div>
        <div class="list" id="qlist"><div class="empty">点上面的按钮开始扫描</div></div>
        <div class="hint">点字母 = 直接在该题上选中对应选项；<code>AI</code> 需要先在设置里填 Key，结果请自己复核。</div>
      </div>

      <div class="view" data-view="cfg">
        <div class="kv"><label>DeepSeek API Key（仅存本机）</label>
          <input id="apiKey" type="password" placeholder="sk-..."></div>
        <div class="kv"><label>模型</label>
          <input id="model" type="text" placeholder="deepseek-chat"></div>
        <div class="row"><button class="pri" id="btnSave">保存设置</button>
          <button id="btnTest">测试连通</button></div>
        <div class="hint">
          申请地址：platform.deepseek.com → API keys。<br>
          Key 存在 <code>chrome.storage.local</code>，只在本机；请求由后台发出，不经第三方。<br>
          不填 Key 也能用：代码输入和选择题点选都是纯前端功能。
        </div>
      </div>
    </div>
  </div>`;

  let host = null;
  let sr = null;
  let els = {};

  function setStatus(text) {
    if (els.status) els.status.textContent = text;
  }

  function toast(text) {
    setStatus(text);
  }

  function ensure() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = '__pta_helper_host';
    host.style.cssText =
      'position:fixed;top:86px;right:24px;width:360px;z-index:2147483647;display:block;';
    sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<style>' + CSS + '</style>' + HTML;
    document.documentElement.appendChild(host);

    els = {
      status: sr.getElementById('status'),
      bar: sr.getElementById('bar'),
      codeBox: sr.getElementById('codeBox'),
      mode: sr.getElementById('mode'),
      delay: sr.getElementById('delay'),
      chunk: sr.getElementById('chunk'),
      qlist: sr.getElementById('qlist'),
      editorInfo: sr.getElementById('editorInfo'),
      apiKey: sr.getElementById('apiKey'),
      model: sr.getElementById('model')
    };

    // 阻断页面全局快捷键/粘贴拦截器，保证面板里的输入不受影响
    ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut', 'beforeinput', 'input'].forEach((t) => {
      host.addEventListener(t, (e) => e.stopPropagation());
    });

    wire();
    makeDraggable(sr.getElementById('drag'), host);
    chrome.storage.local.get(DEFAULTS, (cfg) => {
      els.mode.value = cfg.mode;
      els.delay.value = cfg.delay;
      els.chunk.value = cfg.chunk;
      els.apiKey.value = cfg.apiKey;
      els.model.value = cfg.model;
      if (cfg.draft) els.codeBox.value = cfg.draft;
    });
    refreshEditorInfo();
    setInterval(refreshEditorInfo, 3000);
  }

  function refreshEditorInfo() {
    if (!els.editorInfo) return;
    const i = Editor.info();
    els.editorInfo.textContent = i.ok ? '已连接编辑器：' + i.label : i.label;
    els.editorInfo.style.color = i.ok ? '#16a34a' : '#b45309';
  }

  function makeDraggable(handle, el) {
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let ox = 0;
    let oy = 0;
    handle.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.id === 'btnClose') return;
      const r = el.getBoundingClientRect();
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      ox = r.left;
      oy = r.top;
      el.style.left = ox + 'px';
      el.style.top = oy + 'px';
      el.style.right = 'auto';
      try {
        handle.setPointerCapture(e.pointerId);
      } catch (_) {}
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      el.style.left = Math.max(0, Math.min(window.innerWidth - 340, ox + e.clientX - sx)) + 'px';
      el.style.top = Math.max(0, Math.min(window.innerHeight - 80, oy + e.clientY - sy)) + 'px';
    });
    const stop = () => {
      dragging = false;
    };
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }

  function switchTab(name) {
    sr.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
    sr.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.dataset.view === name));
  }

  function saveCfg() {
    chrome.storage.local.set({
      mode: els.mode.value,
      delay: Math.max(0, Number(els.delay.value) || 0),
      chunk: Math.min(20, Math.max(1, Number(els.chunk.value) || 1)),
      apiKey: els.apiKey.value.trim(),
      model: els.model.value.trim() || 'deepseek-chat'
    });
  }

  let typing = false;

  function wire() {
    sr.querySelectorAll('.tab').forEach((b) => {
      b.addEventListener('click', () => switchTab(b.dataset.view));
    });

    sr.getElementById('btnClose').addEventListener('click', hidePanel);

    els.codeBox.addEventListener('input', () => {
      clearTimeout(wire._t);
      wire._t = setTimeout(() => chrome.storage.local.set({ draft: els.codeBox.value }), 600);
    });

    ['mode', 'delay', 'chunk'].forEach((k) => els[k].addEventListener('change', saveCfg));

    sr.getElementById('btnType').addEventListener('click', doType);
    sr.getElementById('btnRead').addEventListener('click', () => {
      const code = Editor.read();
      if (!code) return toast('编辑器里没有内容');
      els.codeBox.value = code;
      chrome.storage.local.set({ draft: code });
      toast('已读取 ' + code.length + ' 字符');
    });
    sr.getElementById('btnClear').addEventListener('click', () => {
      const d = Editor.detect();
      if (!d) return toast('未检测到编辑器');
      try {
        Editor.clear(d);
        toast('已清空');
      } catch (e) {
        toast('清空失败：' + e.message);
      }
    });
    sr.getElementById('btnPaste').addEventListener('click', doPaste);

    sr.getElementById('btnScan').addEventListener('click', doScan);
    sr.getElementById('btnAIAll').addEventListener('click', () => doAIAll());

    sr.getElementById('btnSave').addEventListener('click', () => {
      saveCfg();
      toast('设置已保存');
    });
    sr.getElementById('btnTest').addEventListener('click', doTest);
  }

  async function doPaste() {
    try {
      const txt = await navigator.clipboard.readText();
      if (!txt) return toast('剪贴板是空的');
      els.codeBox.value = txt;
      chrome.storage.local.set({ draft: txt });
      toast('已从剪贴板读取 ' + txt.length + ' 字符');
    } catch (e) {
      toast('读剪贴板失败，请手动 Ctrl+V 到框里');
    }
  }

  async function doType() {
    if (typing) return toast('正在输入中…');
    const code = els.codeBox.value;
    if (!code.trim()) return toast('先往上面的框里放代码');

    const mode = els.mode.value;
    const btn = sr.getElementById('btnType');
    typing = true;
    btn.disabled = true;
    btn.textContent = '输入中…';

    try {
      if (mode === 'instant') {
        Editor.setInstant(code);
        els.bar.style.width = '100%';
        toast('已写入 ' + code.length + ' 字符（瞬间模式）');
      } else {
        let last = 0;
        await Editor.typeHuman(
          code,
          { delay: Number(els.delay.value) || 20, chunk: Number(els.chunk.value) || 1 },
          (done, total) => {
            const now = Date.now();
            if (now - last > 60 || done >= total) {
              last = now;
              els.bar.style.width = ((done / total) * 100).toFixed(1) + '%';
              setStatus('输入中 ' + done + '/' + total);
            }
          }
        );
        els.bar.style.width = '100%';
        toast('输入完成 ' + code.length + ' 字符');
      }
      refreshEditorInfo();
    } catch (e) {
      toast('失败：' + e.message);
      console.warn('[刷题助手]', e);
    } finally {
      typing = false;
      btn.disabled = false;
      btn.textContent = '敲进编辑器';
      setTimeout(() => {
        if (els.bar) els.bar.style.width = '0';
      }, 1200);
    }
  }

  let qs = [];

  function doScan() {
    qs = Choice.scan();
    if (!qs.length) {
      els.qlist.innerHTML = '<div class="empty">没识别到单选题（可能这一页只有编程题）</div>';
      return toast('未发现选择题');
    }
    renderQuestions();
    toast('识别到 ' + qs.length + ' 题');
  }

  function renderQuestions(aiHints) {
    els.qlist.innerHTML = '';
    qs.forEach((q, qi) => {
      const box = document.createElement('div');
      box.className = 'q';

      const head = document.createElement('div');
      head.className = 'qh';
      const n = document.createElement('span');
      n.className = 'qn';
      n.textContent = '#' + (qi + 1);
      const tag = document.createElement('span');
      tag.className = 'aitag';
      tag.textContent = aiHints && aiHints[qi] != null ? 'AI 建议：' + (q.options[aiHints[qi]] || {}).letter : '';
      head.append(n, tag);

      const qt = document.createElement('div');
      qt.className = 'qt';
      qt.textContent = q.stem;
      qt.title = q.stem;

      const opts = document.createElement('div');
      opts.className = 'opts';
      q.options.forEach((o, oi) => {
        const b = document.createElement('button');
        b.className = 'opt';
        b.textContent = o.letter || String.fromCharCode(65 + oi);
        b.title = o.text;
        if (o.radio.checked) b.classList.add('sel');
        if (aiHints && aiHints[qi] === oi) b.classList.add('ai');
        b.addEventListener('click', () => {
          const ok = Choice.select(o.radio);
          if (ok) {
            [...opts.children].forEach((c) => c.classList.remove('sel'));
            b.classList.add('sel');
            toast('已选中 #' + (qi + 1) + ' ' + (o.letter || String.fromCharCode(65 + oi)));
          } else {
            toast('点选没生效，可能该题已被交卷锁定');
          }
        });
        opts.appendChild(b);
      });

      box.append(head, qt, opts);
      els.qlist.appendChild(box);
    });
  }

  let aiBusy = false;

  async function doAIAll() {
    if (aiBusy) return toast('AI 正在作答…');
    if (!qs.length) {
      doScan();
      if (!qs.length) return;
    }
    const cfg = await chrome.storage.local.get(DEFAULTS);
    if (!cfg.apiKey) {
      switchTab('cfg');
      return toast('先在设置里填 DeepSeek API Key');
    }

    aiBusy = true;
    const btn = sr.getElementById('btnAIAll');
    btn.disabled = true;
    btn.textContent = 'AI 作答中…';
    const hints = {};
    let ok = 0;

    try {
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i];
        setStatus('AI 作答 ' + (i + 1) + '/' + qs.length);
        const prompt =
          '题目（含选项，请判断唯一正确答案）：\n' +
          q.stem +
          '\n\n只输出 JSON：{"answer":"A","reason":"不超过40字"}';
        try {
          const raw = await sendToBackground({ type: 'DEEPSEEK', kind: 'choice', payload: prompt });
          const idx = parseAnswerLetter(raw, q.options);
          if (idx == null) continue;
          hints[i] = idx;
          Choice.select(q.options[idx].radio);
          ok++;
        } catch (e) {
          toast('第 ' + (i + 1) + ' 题失败：' + e.message);
        }
        renderQuestions(hints);
        await sleep(400);
      }
      renderQuestions(hints);
      toast('AI 已作答 ' + ok + '/' + qs.length + ' 题，请复核');
    } finally {
      aiBusy = false;
      btn.disabled = false;
      btn.textContent = 'AI 全部作答';
    }
  }

  async function doTest() {
    saveCfg();
    const btn = sr.getElementById('btnTest');
    btn.disabled = true;
    btn.textContent = '测试中…';
    try {
      const raw = await sendToBackground({ type: 'DEEPSEEK', kind: 'choice', payload: '1+1=? 选项：A.1 B.2 C.3 D.4' });
      toast('连通正常：' + raw.replace(/\s+/g, ' ').slice(0, 24));
    } catch (e) {
      toast('失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连通';
    }
  }

  function showPanel() {
    ensure();
    host.style.display = 'block';
  }

  function hidePanel() {
    if (host) host.style.display = 'none';
  }

  function togglePanel() {
    if (host && host.isConnected && host.style.display !== 'none') hidePanel();
    else showPanel();
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'TOGGLE_PANEL') togglePanel();
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.ctrlKey && e.shiftKey && (e.key === 'Y' || e.key === 'y')) {
        e.preventDefault();
        togglePanel();
      }
    },
    true
  );

  // 只在用户主动点击图标时出现，避免影响正常答题
  console.log('[PTA 刷题助手] 已加载，按 Ctrl+Shift+Y 或点扩展图标打开面板');
})();
