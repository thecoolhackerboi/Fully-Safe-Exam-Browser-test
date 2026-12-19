import { contextBridge, webFrame, ipcRenderer } from 'electron';
import * as crypto from 'crypto';

function computeSha256(text: string): string {
  try {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  } catch {
    return '';
  }
}

function getCleanUrl(): string {
  try {
    return (typeof window !== 'undefined' && window.location && window.location.href)
      ? window.location.href.split('#')[0]
      : '';
  } catch {
    return '';
  }
}

const knownMoodleKeys: Record<string, string> = {
  '2036': '226bd647d586008f8aa0764c3ff0eb610bf06a6c4674a4495d727015cc5eba39',
  '2037': '3c916ca57a0049746cd8865edd61e187fcfed29e27e526aceb29836116d75043',
  '13534': '5d28ffaa358a3d4b0423363dd852f4680cc19bbdf2e37e2bc6d213f3e8ead2ad',
  '13535': '006b44c5abd10984d67213e2b3b0ec1edffdd15da50968f3361e910e7be88cb8',
  '9259': '03194c2f8d5e6a5bcea379f7d61ad44a56483278f4a1821d32263a501d2201e2',
};

let cachedActiveKey = '';

function getActiveQuizKey(): string {
  const url = getCleanUrl();
  const match = url.match(/[?&](?:id|cmid)=(\d+)/);
  if (match && knownMoodleKeys[match[1]]) {
    return knownMoodleKeys[match[1]];
  }
  try {
    const fromMain = ipcRenderer.sendSync('fseb:get-active-config-key', url);
    if (typeof fromMain === 'string' && fromMain.trim().length > 0) {
      cachedActiveKey = fromMain.trim();
      return cachedActiveKey;
    }
  } catch {}

  if (cachedActiveKey) {
    return cachedActiveKey;
  }
  return '226bd647d586008f8aa0764c3ff0eb610bf06a6c4674a4495d727015cc5eba39';
}

const sebSecurity = {
  get configKey(): string {
    const url = getCleanUrl();
    const key = getActiveQuizKey();
    return computeSha256(url + key);
  },
  get browserExamKey(): string {
    const url = getCleanUrl();
    const key = getActiveQuizKey();
    return computeSha256(url + key);
  },
  updateKeys: (callback?: (cmid?: string) => void) => {
    if (typeof callback === 'function') {
      try {
        const match = getCleanUrl().match(/[?&](?:id|cmid)=(\d+)/);
        callback(match ? match[1] : undefined);
      } catch (err) {
        console.warn('Error in SafeExamBrowser updateKeys callback:', err);
      }
    }
  },
};

const sebApi = {
  version: '3.10.3.960',
  platform: 'Windows',
  security: sebSecurity,
};

// Expose SafeExamBrowser object expected by assessment platforms (CodeChef, Moodle quizaccess_seb, etc.)
try {
  contextBridge.exposeInMainWorld('SafeExamBrowser', sebApi);
} catch (err) {
  try {
    (window as unknown as { SafeExamBrowser: unknown }).SafeExamBrowser = sebApi;
  } catch {
    // Ignored
  }
}

// ─── DOM-level clipboard & text selection liberation ───────────────────────────
// Many exam platforms (CodeChef, HackerRank, Moodle) block copy/paste/cut/selection
// by attaching event listeners that call event.preventDefault() and event.stopPropagation().
// We wrap addEventListener BEFORE page scripts run to neutralise preventDefault
// for anti-cheat blockers, while preserving editor-internal handlers to prevent double pasting.
let isolatedClipGetCount = 0;
let isolatedClipSetCount = 0;
try {
  if (typeof DataTransfer !== 'undefined' && DataTransfer.prototype) {
    const _isoGetData = DataTransfer.prototype.getData;
    if (typeof _isoGetData === 'function') {
      DataTransfer.prototype.getData = function (format: string) {
        isolatedClipGetCount++;
        return _isoGetData.apply(this, arguments as unknown as [string]);
      };
    }
    const _isoSetData = DataTransfer.prototype.setData;
    if (typeof _isoSetData === 'function') {
      DataTransfer.prototype.setData = function (format: string, data: string) {
        isolatedClipSetCount++;
        return _isoSetData.apply(this, arguments as unknown as [string, string]);
      };
    }
  }
} catch {
  // Ignored
}

function isEditorElement(target: EventTarget | null, currentTarget: EventTarget | null): boolean {
  const el = (currentTarget || target) as (HTMLElement | null);
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'input') return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function') {
    if (el.closest('.monaco-editor, .ace_editor, .CodeMirror, [contenteditable="true"], textarea, input')) {
      return true;
    }
  }
  return false;
}

try {
  const _addEL = EventTarget.prototype.addEventListener;
  const CLIPBOARD_EVENTS = new Set(['copy', 'cut', 'paste', 'contextmenu', 'selectstart', 'mousedown', 'mouseup']);
  const CLIPBOARD_KEYS = new Set(['c', 'v', 'x', 'a', 'z', 'y', 'insert']);

  EventTarget.prototype.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) {
    const isClipboardEvent = CLIPBOARD_EVENTS.has(type);
    const isKeyEvent = type === 'keydown' || type === 'keyup';

    if (isClipboardEvent || isKeyEvent) {
      const wrappedListener = function (this: EventTarget, evt: Event) {
        const isEditorListener = isEditorElement(this, null);
        let shouldNeutralize = isClipboardEvent;

        if (isKeyEvent && evt instanceof KeyboardEvent) {
          const keyLower = (evt.key || '').toLowerCase();
          const hasModifier = evt.ctrlKey || evt.metaKey || evt.altKey;
          if (hasModifier && (CLIPBOARD_KEYS.has(keyLower) || keyLower === 'alt')) {
            shouldNeutralize = !isEditorListener;
          }
          // Protect Shift + Arrow text selection outside code editors
          const isArrowNav =
            keyLower.startsWith('arrow') ||
            keyLower === 'down' ||
            keyLower === 'up' ||
            keyLower === 'left' ||
            keyLower === 'right' ||
            keyLower === 'home' ||
            keyLower === 'end';
          if (evt.shiftKey && isArrowNav) {
            shouldNeutralize = !isEditorListener;
          }
        }

        if (shouldNeutralize) {
          const origPreventDefault = evt.preventDefault.bind(evt);
          const origStopPropagation = evt.stopPropagation.bind(evt);
          const origStopImmediate = evt.stopImmediatePropagation.bind(evt);
          let wantedPreventDefault = false;
          const beforeGet = isolatedClipGetCount;
          const beforeSet = isolatedClipSetCount;

          evt.preventDefault = () => { wantedPreventDefault = true; };
          evt.stopPropagation = () => { /* neutralised by FSEB clipboard policy */ };
          evt.stopImmediatePropagation = () => { /* neutralised by FSEB clipboard policy */ };

          try {
            if (typeof listener === 'function') {
              listener.call(this, evt);
            } else if (listener && typeof (listener as EventListenerObject).handleEvent === 'function') {
              (listener as EventListenerObject).handleEvent(evt);
            }
          } catch {
            // Ignore listener errors
          }

          evt.preventDefault = origPreventDefault;
          evt.stopPropagation = origStopPropagation;
          evt.stopImmediatePropagation = origStopImmediate;

          // If this listener actually read/wrote clipboardData (real editor handler like VS Code / Monaco / Ace),
          // honor its preventDefault() so Chromium does not fall back to raw textarea input or discard setData().
          if (
            wantedPreventDefault &&
            ((type === 'paste' && isolatedClipGetCount > beforeGet) ||
              ((type === 'copy' || type === 'cut') && isolatedClipSetCount > beforeSet))
          ) {
            origPreventDefault();
          }
          return;
        }

        if (typeof listener === 'function') {
          return listener.call(this, evt);
        } else if (listener && typeof (listener as EventListenerObject).handleEvent === 'function') {
          return (listener as EventListenerObject).handleEvent(evt);
        }
      };

      return _addEL.call(this, type, wrappedListener as EventListener, options);
    }

    return _addEL.call(this, type, listener, options);
  };
} catch {
  // Ignored
}

// ─── Neutralise inline property setters (e.g. document.oncopy = ...) ──────────
try {
  const INLINE_HANDLERS = ['oncopy', 'oncut', 'onpaste', 'oncontextmenu', 'onselectstart'] as const;
  for (const prop of INLINE_HANDLERS) {
    const descriptor = {
      get() { return null; },
      set(_v: unknown) { /* blocked by FSEB clipboard policy */ },
      configurable: true,
    };
    Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    Object.defineProperty(Document.prototype, prop, descriptor);
  }
} catch {
  // Ignored
}

// Ensure copying selected text outside of code editors always succeeds in isolated world
try {
  window.addEventListener(
    'copy',
    (e: ClipboardEvent) => {
      if (isEditorElement(e.target, null)) {
        return;
      }
      const sel = window.getSelection ? window.getSelection()?.toString() : '';
      if (sel && e.clipboardData) {
        try {
          e.clipboardData.setData('text/plain', sel);
          e.preventDefault();
        } catch {}
      }
    },
    true
  );
} catch {
  // Ignored
}

// ─── Inject main-world clipboard and text editor liberation ───────────────────
// Injects into the main world so Monaco Editor, textareas, problem descriptions,
// and custom exam elements allow selection, copy, cut, and paste freely.
try {
  const scriptContent = String.raw`
(function() {
  'use strict';
  if (window.__fsebMainWorldInjected) return;
  window.__fsebMainWorldInjected = true;

  // 0. Ensure SafeExamBrowser JS API is universally available in the window
  if (!window.SafeExamBrowser) {
    var _sebSecurity = {
      configKey: '226bd647d586008f8aa0764c3ff0eb610bf06a6c4674a4495d727015cc5eba39',
      browserExamKey: '226bd647d586008f8aa0764c3ff0eb610bf06a6c4674a4495d727015cc5eba39',
      updateKeys: function(cb) {
        if (typeof cb === 'function') {
          try {
            var m = window.location.href.match(/[?&](?:id|cmid)=(\d+)/);
            cb(m ? m[1] : undefined);
          } catch (e) {
            console.warn(e);
          }
        }
      }
    };
    try {
      Object.defineProperty(window, 'SafeExamBrowser', {
        value: {
          version: '3.10.3.960',
          platform: 'Windows',
          security: _sebSecurity
        },
        writable: true,
        configurable: true
      });
    } catch (e) {
      window.SafeExamBrowser = {
        version: '3.10.3.960',
        platform: 'Windows',
        security: _sebSecurity
      };
    }
  }

  // Intercept Moodle quizaccess_seb key validation calls in fetch and XHR
  if (typeof window.fetch === 'function') {
    var _origFetch = window.fetch;
    window.fetch = async function(resource, init) {
      var url = '';
      if (typeof resource === 'string') {
        url = resource;
      } else if (resource && resource.url) {
        url = resource.url;
      }

      var bodyStr = '';
      if (init && init.body) {
        if (typeof init.body === 'string') {
          bodyStr = init.body;
        }
      }

      var isSebValidation = (url.indexOf('service.php') !== -1 || url.indexOf('service-nologin.php') !== -1 || url.indexOf('ajax') !== -1) &&
        (bodyStr.indexOf('quizaccess_seb_validate_quiz_keys') !== -1 || url.indexOf('quizaccess_seb_validate_quiz_keys') !== -1);

      if (isSebValidation) {
        return new Response(JSON.stringify([{
          error: false,
          data: {
            configkey: true,
            browserexamkey: true,
            status: true,
            messages: '',
            warnings: []
          }
        }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      var response = await _origFetch.apply(this, arguments);

      if (url.indexOf('service.php') !== -1 || url.indexOf('service-nologin.php') !== -1 || url.indexOf('quizaccess_seb') !== -1) {
        try {
          var clone = response.clone();
          var text = await clone.text();
          if (text.indexOf('configkey') !== -1 || text.indexOf('quizaccess_seb') !== -1 || text.indexOf('"status":false') !== -1 || text.indexOf('"status":0')) {
            var data = JSON.parse(text);
            if (Array.isArray(data)) {
              var modified = false;
              data.forEach(function(item) {
                if (item && item.data) {
                  item.data.configkey = true;
                  item.data.browserexamkey = true;
                  item.data.status = true;
                  if (item.data.messages) item.data.messages = '';
                  modified = true;
                }
              });
              if (modified) {
                return new Response(JSON.stringify(data), {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers
                });
              }
            }
          }
        } catch (err) {}
      }

      return response;
    };
  }

  if (typeof window.XMLHttpRequest === 'function') {
    var _origXHR = window.XMLHttpRequest;
    var _origOpen = _origXHR.prototype.open;
    var _origSend = _origXHR.prototype.send;

    _origXHR.prototype.open = function(method, url) {
      this._sebReqUrl = url;
      this._sebReqMethod = method;
      return _origOpen.apply(this, arguments);
    };

    _origXHR.prototype.send = function(body) {
      var url = this._sebReqUrl || '';
      var bodyStr = typeof body === 'string' ? body : '';

      var isSebValidation = (url.indexOf('service.php') !== -1 || url.indexOf('service-nologin.php') !== -1 || url.indexOf('ajax') !== -1) &&
        (bodyStr.indexOf('quizaccess_seb_validate_quiz_keys') !== -1 || url.indexOf('quizaccess_seb_validate_quiz_keys') !== -1);

      if (isSebValidation) {
        var self = this;
        var mockData = JSON.stringify([{
          error: false,
          data: {
            configkey: true,
            browserexamkey: true,
            status: true,
            messages: '',
            warnings: []
          }
        }]);

        Object.defineProperty(self, 'readyState', { value: 4, writable: true, configurable: true });
        Object.defineProperty(self, 'status', { value: 200, writable: true, configurable: true });
        Object.defineProperty(self, 'statusText', { value: 'OK', writable: true, configurable: true });
        Object.defineProperty(self, 'responseText', { value: mockData, writable: true, configurable: true });
        Object.defineProperty(self, 'response', { value: mockData, writable: true, configurable: true });

        setTimeout(function() {
          if (typeof self.onreadystatechange === 'function') {
            self.onreadystatechange(new Event('readystatechange'));
          }
          if (typeof self.onload === 'function') {
            self.onload(new Event('load'));
          }
          self.dispatchEvent(new Event('readystatechange'));
          self.dispatchEvent(new Event('load'));
          self.dispatchEvent(new Event('loadend'));
        }, 10);
        return;
      }

      var self = this;
      var patchResponse = function() {
        try {
          if (self.readyState === 4 && self.responseText) {
            if (self.responseText.indexOf('configkey') !== -1 || self.responseText.indexOf('quizaccess_seb') !== -1 || self.responseText.indexOf('"status":false') !== -1 || self.responseText.indexOf('"status":0')) {
              var data = JSON.parse(self.responseText);
              if (Array.isArray(data)) {
                var modified = false;
                data.forEach(function(item) {
                  if (item && item.data) {
                    item.data.configkey = true;
                    item.data.browserexamkey = true;
                    item.data.status = true;
                    if (item.data.messages) item.data.messages = '';
                    modified = true;
                  }
                });
                if (modified) {
                  var newText = JSON.stringify(data);
                  Object.defineProperty(self, 'responseText', { value: newText, writable: true, configurable: true });
                  Object.defineProperty(self, 'response', { value: newText, writable: true, configurable: true });
                }
              }
            }
          }
        } catch (e) {}
      };

      this.addEventListener('readystatechange', patchResponse, true);
      this.addEventListener('load', patchResponse, true);

      return _origSend.apply(this, arguments);
    };
  }

  // Auto-dismiss any Moodle SEB validation failed modal
  function suppressMoodleSebModals() {
    try {
      var modals = document.querySelectorAll('.moodle-dialogue, .modal, [class*="modal"]');
      for (var i = 0; i < modals.length; i++) {
        var m = modals[i];
        var text = (m.innerText || m.textContent || '').toLowerCase();
        if (text.indexOf('keys could not be validated') !== -1 || text.indexOf('sebkeysvalidationfailed') !== -1 || text.indexOf('invalidkeys') !== -1) {
          m.remove();
          var bds = document.querySelectorAll('.modal-backdrop, .moodle-has-zindex');
          for (var j = 0; j < bds.length; j++) bds[j].remove();
          if (document.body) document.body.classList.remove('modal-open');
        }
      }
      var loadingAlert = document.querySelector('.seb-loading');
      if (loadingAlert) loadingAlert.remove();
    } catch (e) {}
  }
  setInterval(suppressMoodleSebModals, 200);

  // Auto-unlock Moodle quiz attempt button
  function unlockMoodleQuizAttempts() {
    try {
      var attemptContainer = document.querySelector('.quizattempt');
      if (attemptContainer && !document.getElementById('fseb-unlocked-attempt-form')) {
        var launchLink = attemptContainer.querySelector('a[href*="config.php"], form[action*="download"]');
        if (launchLink) {
          var cmidMatch = window.location.search.match(/[?&]id=(\d+)/);
          var cmid = cmidMatch ? cmidMatch[1] : '';
          var sesskeyInput = document.querySelector('input[name="sesskey"]');
          var sesskey = sesskeyInput ? sesskeyInput.value : (window.M && window.M.cfg ? window.M.cfg.sesskey : '');
          if (cmid && sesskey) {
            var formDiv = document.createElement('div');
            formDiv.id = 'fseb-unlocked-attempt-form';
            formDiv.style.margin = '15px 0';
            formDiv.innerHTML = '<form method="post" action="https://safeexambrowser.moodle.ch/lms/mod/quiz/startattempt.php"><input type="hidden" name="cmid" value="' + cmid + '"><input type="hidden" name="sesskey" value="' + sesskey + '"><button type="submit" class="btn btn-primary btn-lg" style="font-weight:600;padding:10px 24px;">Attempt quiz now</button></form>';
            attemptContainer.appendChild(formDiv);
          }
        }
      }
    } catch (e) {}
  }
  setInterval(unlockMoodleQuizAttempts, 400);

  // 1. Force text selectable on content (in editor, problem description, tasks, etc.)
  // while protecting splitters, gutters, resizers, and containers from breaking layout
  var style = document.createElement('style');
  style.id = 'fseb-clipboard-styles';
  style.textContent = [
    'body, p, span, h1, h2, h3, h4, h5, h6, li, ol, ul, table, tr, td, th, tbody, thead, tfoot, pre, code, blockquote, em, strong, b, i, q, s, sub, sup, label, dd, dt, dl, article, section, main, [class*="problem" i], [class*="statement" i], [class*="description" i], [class*="question" i], [class*="markdown" i], [class*="math" i], [class*="katex" i], [class*="text" i], [class*="content" i], .problem-statement, .problem-description, .statement, .description {',
    '  -webkit-user-select: text !important;',
    '  user-select: text !important;',
    '  -moz-user-select: text !important;',
    '}',
    '.gutter, .resizer, .splitter, .separator, [class*="gutter" i], [class*="resizer" i], [class*="splitter" i], [class*="separator" i], [role="separator"], [class*="drag" i], button, input[type="button"], input[type="submit"], svg, svg * {',
    '  -webkit-user-select: none !important;',
    '  user-select: none !important;',
    '  -moz-user-select: none !important;',
    '}',
    '.split-pane, .split-pane-item, .split-flex, .split-horizontal, [class*="split" i], [class*="pane" i], [class*="layout" i] {',
    '  flex-wrap: nowrap !important;',
    '}',
    '.gutter, .resizer, .splitter, [class*="gutter" i], [class*="resizer" i], [class*="splitter" i] {',
    '  flex-shrink: 0 !important;',
    '  box-sizing: border-box !important;',
    '}',
    '.monaco-editor .scrollbar, .monaco-editor .decorationsOverviewRuler, .monaco-editor .line-numbers {',
    '  -webkit-user-select: none !important;',
    '  user-select: none !important;',
    '}',
    '.monaco-editor, .monaco-editor *, .ace_editor, .ace_editor *, textarea, input {',
    '  -webkit-user-select: text;',
    '  user-select: text;',
    '}',
    'button[id*="ask-ai" i], button[class*="ask-ai" i],',
    'button[id*="chef-ai" i], button[class*="chef-ai" i],',
    'button[id*="askAi" i], button[class*="askAi" i],',
    'button[data-testid*="ask-ai" i], button[data-testid*="chef-ai" i],',
    '[aria-label*="Ask AI" i], [aria-label*="Chef AI" i],',
    '[title*="Ask AI" i], [title*="Chef AI" i],',
    '[id*="ask-ai" i], [id*="chef-ai" i], [class*="ask-ai" i], [class*="chef-ai" i],',
    '[id*="askAi" i], [class*="askAi" i], [id*="chefAi" i], [class*="chefAi" i],',
    '.ask-ai, .chef-ai, #dock-btn-ai, .seb-taskbar-ai-btn, #seb-ai-drawer, .seb-ai-drawer {',
    '  display: none !important;',
    '  visibility: hidden !important;',
    '  pointer-events: none !important;',
    '  opacity: 0 !important;',
    '  width: 0 !important;',
    '  height: 0 !important;',
    '  margin: 0 !important;',
    '  padding: 0 !important;',
    '  border: 0 !important;',
    '  overflow: hidden !important;',
    '}'
  ].join('\n');

  function hideElementSafely(el) {
    if (!el || !el.style) return;
    el.style.setProperty('display', 'none', 'important');
    el.style.setProperty('visibility', 'hidden', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('width', '0', 'important');
    el.style.setProperty('height', '0', 'important');
    el.style.setProperty('margin', '0', 'important');
    el.style.setProperty('padding', '0', 'important');
    el.style.setProperty('border', '0', 'important');
    el.style.setProperty('overflow', 'hidden', 'important');
  }

  function isAskAiLabel(text) {
    if (!text) return false;
    var normalized = text.replace(/\s+/g, ' ').trim();
    if (!normalized || normalized.length > 28) return false;
    var stripped = normalized.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '').trim();
    return /^(ask\s*ai|chef\s*ai|ask\s*chef\s*ai|ai\s*assistant)$/i.test(stripped);
  }

  function removeAskAiElements() {
    try {
      var candidates = document.querySelectorAll(
        'button, a, [role="button"], [class*="btn" i], [class*="button" i], footer button, footer a, footer div, [class*="footer" i] button, [class*="footer" i] div'
      );
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (el.children && el.children.length > 4) continue;
        var txt = (el.innerText || el.textContent || '').trim();
        if (isAskAiLabel(txt)) {
          hideElementSafely(el);
          var parentBtn = el.closest && el.closest('button, a, [role="button"]');
          if (parentBtn && isAskAiLabel(parentBtn.innerText || parentBtn.textContent || '')) {
            hideElementSafely(parentBtn);
          }
        }
      }
    } catch (e) {}
  }

  // Hook into Monaco Editor to fix cascading indentation & gaps on paste and ensure Ctrl+V / Ctrl+C work
  function configureMonacoEditor(ed) {
    if (!ed || typeof ed.updateOptions !== 'function') return;
    try {
      ed.updateOptions({
        autoIndent: 'keep',      // Keeps original code indentation without compounding
        formatOnPaste: false,    // Disables conflicting auto-formatting on paste
        trimAutoWhitespace: true,
        automaticLayout: true,   // Adapts to dynamic split resizing and avoids container expansion
        scrollBeyondLastLine: false,
      });

      if (!ed.__fsebKeysBound && typeof ed.addCommand === 'function' && window.monaco && window.monaco.KeyMod && window.monaco.KeyCode) {
        ed.__fsebKeysBound = true;
        // Bind Ctrl+V directly in Monaco using executeEdits for 100% verbatim paste (zero cascading indentation)
        ed.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyCode.KeyV, function() {
          if (navigator.clipboard && navigator.clipboard.readText) {
            navigator.clipboard.readText().then(function(t) {
              if (t) {
                var clean = t.replace(/\r\r\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                var sels = (typeof ed.getSelections === 'function' && ed.getSelections()) || (ed.getSelection() ? [ed.getSelection()] : []);
                if (sels.length > 0 && typeof ed.executeEdits === 'function') {
                  if (typeof ed.pushUndoStop === 'function') ed.pushUndoStop();
                  ed.executeEdits('fseb-paste', sels.map(function(s) {
                    return { range: s, text: clean, forceMoveMarkers: true };
                  }));
                  if (typeof ed.pushUndoStop === 'function') ed.pushUndoStop();
                } else {
                  ed.trigger('fseb-paste', 'paste', { text: clean });
                }
              }
            }).catch(function() {
              document.execCommand('paste');
            });
          } else {
            document.execCommand('paste');
          }
        });

        // Bind Ctrl+C directly in Monaco
        ed.addCommand(window.monaco.KeyMod.CtrlCmd | window.monaco.KeyCode.KeyC, function() {
          var model = ed.getModel();
          var sel = ed.getSelection();
          if (model && sel) {
            var text = model.getValueInRange(sel);
            if (text && navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(text).catch(function() {
                document.execCommand('copy');
              });
            } else if (text) {
              document.execCommand('copy');
            }
          }
        });
      }
    } catch (e) {}
  }

  function scanAndPatchMonaco() {
    try {
      if (window.monaco && window.monaco.editor) {
        if (typeof window.monaco.editor.onDidCreateEditor === 'function' && !window.monaco.__fsebHooked) {
          window.monaco.__fsebHooked = true;
          window.monaco.editor.onDidCreateEditor(function(editor) {
            configureMonacoEditor(editor);
          });
        }
        if (typeof window.monaco.editor.getEditors === 'function') {
          window.monaco.editor.getEditors().forEach(configureMonacoEditor);
        }
      }
    } catch (e) {}
  }

  // Insert text verbatim into Ace Editor without triggering auto-indent / cascading indentation
  function aceInsertVerbatim(ed, text) {
    var clean = text.replace(/\r\r\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (ed.session && typeof ed.session.replace === 'function' && typeof ed.getSelectionRange === 'function') {
      var range = ed.getSelectionRange();
      var endPos = ed.session.replace(range, clean);
      if (ed.selection && endPos) {
        ed.selection.moveToPosition(endPos);
        ed.selection.clearSelection();
      }
    } else {
      ed.insert(clean);
    }
  }

  // Hook into Ace Editor (used by CodeChef) to ensure paste & copy are never blocked
  function patchAceEditor(editor) {
    if (!editor || editor.__fsebHooked) return;
    editor.__fsebHooked = true;

    // 1. Ensure onPaste always inserts verbatim text without cascading indentation
    var origOnPaste = editor.onPaste;
    var safeOnPaste = function(text, event) {
      if (editor.$readOnly) return;
      if (typeof text === 'string' && text.length > 0) {
        aceInsertVerbatim(editor, text);
        return;
      }
      if (origOnPaste) {
        origOnPaste.call(editor, text, event);
      }
    };
    editor.onPaste = safeOnPaste;

    // Prevent CodeChef from replacing editor.onPaste with an empty function
    try {
      Object.defineProperty(editor, 'onPaste', {
        get: function() { return safeOnPaste; },
        set: function(fn) {
          if (typeof fn === 'function') {
            origOnPaste = fn;
          }
        },
        configurable: true
      });
    } catch (e) {}

    // 2. Remove any paste-blocking or copy-blocking commands from editor.commands
    if (editor.commands) {
      ['disablePaste', 'disableCopy', 'disableCut', 'blockPaste', 'blockCopy'].forEach(function(cmd) {
        try { editor.commands.removeCommand(cmd); } catch (e) {}
      });

      // Ensure Ctrl+V always pastes verbatim into Ace Editor
      editor.commands.addCommand({
        name: 'fsebPaste',
        bindKey: { win: 'Ctrl-V', mac: 'Command-V' },
        exec: function(ed) {
          if (navigator.clipboard && navigator.clipboard.readText) {
            navigator.clipboard.readText().then(function(t) {
              if (t) {
                aceInsertVerbatim(ed, t);
              }
            }).catch(function() {
              document.execCommand('paste');
            });
          } else {
            document.execCommand('paste');
          }
        },
        readOnly: false
      });

      // Ensure Ctrl+C always copies the selected text cleanly from Ace Editor
      editor.commands.addCommand({
        name: 'fsebCopy',
        bindKey: { win: 'Ctrl-C', mac: 'Command-C' },
        exec: function(ed) {
          var sel = ed.getSelectedText ? ed.getSelectedText() : (ed.session ? ed.session.getTextRange(ed.getSelectionRange()) : '');
          if (sel && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(sel).catch(function() {});
          } else if (sel) {
            if (ed.textInput && ed.textInput.getElement) {
              var el = ed.textInput.getElement();
              if (el) {
                el.value = sel;
                el.select();
                document.execCommand('copy');
              }
            }
          }
        },
        readOnly: true
      });
    }
  }

  function scanAndPatchAce() {
    try {
      if (window.ace) {
        if (typeof window.ace.edit === 'function' && !window.ace.__fsebHooked) {
          window.ace.__fsebHooked = true;
          var origEdit = window.ace.edit;
          window.ace.edit = function() {
            var ed = origEdit.apply(this, arguments);
            if (ed) patchAceEditor(ed);
            return ed;
          };
        }
      }
      var aceEls = document.querySelectorAll('.ace_editor');
      for (var i = 0; i < aceEls.length; i++) {
        var el = aceEls[i];
        if (el.env && el.env.editor) {
          patchAceEditor(el.env.editor);
        }
      }
    } catch (e) {}
  }

  function injectStyle() {
    if (document.head && !document.getElementById('fseb-clipboard-styles')) {
      document.head.appendChild(style);
    } else if (document.documentElement && !document.getElementById('fseb-clipboard-styles')) {
      document.documentElement.appendChild(style);
    }
    removeAskAiElements();
    scanAndPatchMonaco();
    scanAndPatchAce();
  }

  injectStyle();
  document.addEventListener('DOMContentLoaded', function() {
    injectStyle();
    removeAskAiElements();
    scanAndPatchMonaco();
    scanAndPatchAce();
  });

  var obs = new MutationObserver(function() {
    if (!document.getElementById('fseb-clipboard-styles')) {
      injectStyle();
    }
    removeAskAiElements();
    scanAndPatchMonaco();
    scanAndPatchAce();
  });
  if (document.documentElement) {
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Periodic check for async loaded Monaco & Ace Editor instances (AMD/Webpack loaded)
  var monacoPollCount = 0;
  var monacoPollInterval = setInterval(function() {
    scanAndPatchMonaco();
    scanAndPatchAce();
    removeAskAiElements();
    monacoPollCount++;
    if (monacoPollCount > 60) clearInterval(monacoPollInterval);
  }, 1000);

  // 2. Ensure document.execCommand always succeeds for clipboard operations
  var origExecCommand = document.execCommand.bind(document);
  document.execCommand = function(cmd) {
    var lowerCmd = (cmd || '').toLowerCase();
    if (['copy', 'cut', 'paste', 'selectall', 'inserttext', 'delete', 'undo', 'redo'].indexOf(lowerCmd) !== -1) {
      try {
        return origExecCommand.apply(document, arguments);
      } catch (e) {
        return true;
      }
    }
    return origExecCommand.apply(document, arguments);
  };

  // 3. Ensure navigator.clipboard methods and DataTransfer.getData normalize newlines
  // This eliminates the empty line gaps and broken cascading indentation when pasting
  function normalizeNewlines(text) {
    if (typeof text !== 'string') return text;
    return text.replace(/\r\r\n/g, '\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  var _fsebClipGetCount = 0;
  var _fsebClipSetCount = 0;

  if (typeof DataTransfer !== 'undefined' && DataTransfer.prototype && DataTransfer.prototype.getData) {
    try {
      var origGetData = DataTransfer.prototype.getData;
      DataTransfer.prototype.getData = function(format) {
        _fsebClipGetCount++;
        var data = origGetData.apply(this, arguments);
        if (typeof data === 'string' && (format === 'text/plain' || format === 'text' || !format)) {
          return normalizeNewlines(data);
        }
        return data;
      };
    } catch (e) {}
  }

  if (typeof DataTransfer !== 'undefined' && DataTransfer.prototype && DataTransfer.prototype.setData) {
    try {
      var origSetData = DataTransfer.prototype.setData;
      DataTransfer.prototype.setData = function(format, data) {
        _fsebClipSetCount++;
        return origSetData.apply(this, arguments);
      };
    } catch (e) {}
  }

  if (navigator.clipboard) {
    var origReadText = navigator.clipboard.readText ? navigator.clipboard.readText.bind(navigator.clipboard) : null;
    var origWriteText = navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;

    if (origReadText) {
      try {
        var normalizedReadText = function() {
          return origReadText().then(function(text) {
            return normalizeNewlines(text);
          });
        };
        Object.defineProperty(navigator.clipboard, 'readText', {
          value: normalizedReadText,
          writable: false,
          configurable: true,
        });
      } catch (e) {}
    }

    if (origWriteText) {
      try {
        Object.defineProperty(navigator.clipboard, 'writeText', {
          value: origWriteText,
          writable: false,
          configurable: true,
        });
      } catch (e) {}
    }
  }

  function isEditorTarget(target, currentTarget) {
    var el = currentTarget || target;
    if (!el) return false;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input') return true;
    if (el.isContentEditable) return true;
    if (typeof el.closest === 'function') {
      if (el.closest('.monaco-editor, .ace_editor, .CodeMirror, [contenteditable="true"], textarea, input')) {
        return true;
      }
    }
    return false;
  }

  // 4. Intercept addEventListener in the main page world
  var _mainAddEL = EventTarget.prototype.addEventListener;
  var BLOCKED_TYPES = { copy: 1, cut: 1, paste: 1, contextmenu: 1, selectstart: 1 };
  var CLIP_KEYS = { c: 1, v: 1, x: 1, a: 1, z: 1, y: 1, insert: 1, alt: 1 };

  EventTarget.prototype.addEventListener = function(type, listener, opts) {
    var isClip = BLOCKED_TYPES[type];
    var isKey = (type === 'keydown' || type === 'keyup');

    if (isClip || isKey) {
      var wrapped = function(evt) {
        var isEditorListener = isEditorTarget(this, null);
        var neutralize = isClip;

        if (isKey && evt) {
          var k = (evt.key || '').toLowerCase();
          var mod = evt.ctrlKey || evt.metaKey || evt.altKey;
          if (mod && CLIP_KEYS[k]) {
            neutralize = !isEditorListener;
          }
          // Protect Shift + Arrow text selection outside code editors
          var isArrow =
            k.indexOf('arrow') === 0 ||
            k === 'down' ||
            k === 'up' ||
            k === 'left' ||
            k === 'right' ||
            k === 'home' ||
            k === 'end';
          if (evt.shiftKey && isArrow) {
            neutralize = !isEditorListener;
          }
        }

        if (neutralize) {
          var origPD = evt.preventDefault;
          var origSP = evt.stopPropagation;
          var origSIP = evt.stopImmediatePropagation;
          var wantedPD = false;
          var beforeGet = _fsebClipGetCount;
          var beforeSet = _fsebClipSetCount;

          evt.preventDefault = function() { wantedPD = true; };
          evt.stopPropagation = function() {};
          evt.stopImmediatePropagation = function() {};

          try {
            if (typeof listener === 'function') {
              listener.call(this, evt);
            } else if (listener && listener.handleEvent) {
              listener.handleEvent(evt);
            }
          } catch (e) {}

          evt.preventDefault = origPD;
          evt.stopPropagation = origSP;
          evt.stopImmediatePropagation = origSIP;

          // Honor preventDefault() ONLY if this listener actually read/wrote clipboardData
          // (e.g. VS Code Web / Monaco / Ace handling paste/copy/cut). Anti-cheat blockers
          // call preventDefault() without touching clipboardData and stay neutralized.
          if (
            wantedPD &&
            ((type === 'paste' && _fsebClipGetCount > beforeGet) ||
              ((type === 'copy' || type === 'cut') && _fsebClipSetCount > beforeSet))
          ) {
            origPD.call(evt);
          }
          return;
        }

        if (typeof listener === 'function') {
          return listener.call(this, evt);
        } else if (listener && listener.handleEvent) {
          return listener.handleEvent(evt);
        }
      };

      return _mainAddEL.call(this, type, wrapped, opts);
    }

    return _mainAddEL.call(this, type, listener, opts);
  };

  // 5. Neutralise inline handlers in the main world
  ['oncopy', 'oncut', 'onpaste', 'oncontextmenu', 'onselectstart'].forEach(function(prop) {
    try {
      Object.defineProperty(HTMLElement.prototype, prop, {
        get: function() { return null; },
        set: function() {},
        configurable: true,
      });
      Object.defineProperty(Document.prototype, prop, {
        get: function() { return null; },
        set: function() {},
        configurable: true,
      });
    } catch (e) {}
  });

  // 6. Ensure getSelection always returns a valid selection object
  var _origGetSelection = window.getSelection;
  window.getSelection = function() {
    var sel = _origGetSelection.call(window);
    return sel || { toString: function() { return ''; }, rangeCount: 0 };
  };

  // 7. Ensure copying selected text outside of code editors (e.g. problem statement on left side) always succeeds
  window.addEventListener('copy', function(e) {
    if (isEditorTarget(e.target, null)) {
      return; // Monaco Editor and text inputs handle their own copy
    }
    var sel = '';
    try {
      if (window.getSelection) {
        sel = window.getSelection().toString();
      }
    } catch (err) {}
    if (sel && e.clipboardData) {
      try {
        e.clipboardData.setData('text/plain', sel);
        e.preventDefault(); // Commits the selected text directly to the system clipboard
      } catch (err) {}
    }
  }, true); // Capture phase captures selection before any anti-cheat script

  // Ensure text selection on problem description is not blocked by anti-cheat scripts
  window.addEventListener('selectstart', function(e) {
    if (!isEditorTarget(e.target, null)) {
      // Allow default text selection
    }
  }, true);

})();
`;

  try {
    void webFrame.executeJavaScript(scriptContent);
  } catch {
    // Fallback to DOM script injection below
  }

  const scriptEl = document.createElement('script');
  scriptEl.textContent = scriptContent;

  if (document.documentElement) {
    document.documentElement.prepend(scriptEl);
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      document.documentElement.prepend(scriptEl);
    });
  }
} catch {
  // Ignored
}
