window.__ModuleLoader__.load({
  id: "dsh-video-storyboard",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    const h = React.createElement;
    const { useEffect, useState } = React;

    const CSS = [
      '[data-dsh-vs]{color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;line-height:20px}',
      '[data-dsh-vs] *{box-sizing:border-box}',
      '[data-dsh-vs] .dsh-vs-section{padding:20px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}',
      '[data-dsh-vs] .dsh-vs-section:first-of-type{padding-top:2px;border-top:0}',
      '[data-dsh-vs] .dsh-vs-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 12px}',
      '[data-dsh-vs] .dsh-vs-section-title{margin:0;font-size:14px;line-height:22px;font-weight:600}',
      '[data-dsh-vs] .dsh-vs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}',
      '[data-dsh-vs] .dsh-vs-field{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '[data-dsh-vs] .dsh-vs-span-2{grid-column:1/-1}',
      '[data-dsh-vs] .dsh-vs-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5c6370)}',
      '[data-dsh-vs] .dsh-vs-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a919e)}',
      '[data-dsh-vs] .dsh-vs-input{width:100%;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;outline:none}',
      '[data-dsh-vs] .dsh-vs-input::placeholder{color:var(--dsw-alias-label-tertiary,#a0a6b0)}',
      '[data-dsh-vs] .dsh-vs-input:focus{border-color:var(--dsw-alias-brand-primary,#4f7cff);box-shadow:0 0 0 3px rgba(79,124,255,.14)}',
      '[data-dsh-vs] .dsh-vs-inline{display:flex;align-items:center;gap:10px;min-height:34px}',
      '[data-dsh-vs] .dsh-vs-toggle{position:relative;width:36px;height:20px;flex:none;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-bg-skeleton,#d9dde4);cursor:pointer;transition:background .15s ease}',
      '[data-dsh-vs] .dsh-vs-toggle.is-on{background:var(--dsw-alias-brand-primary,#4f7cff)}',
      '[data-dsh-vs] .dsh-vs-toggle-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18);transition:transform .15s ease}',
      '[data-dsh-vs] .dsh-vs-toggle.is-on .dsh-vs-toggle-knob{transform:translateX(16px)}',
      '[data-dsh-vs] .dsh-vs-check{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;color:var(--dsw-alias-label-secondary,#5c6370)}',
      '[data-dsh-vs] .dsh-vs-check input{accent-color:var(--dsw-alias-brand-primary,#4f7cff)}',
      '[data-dsh-vs] .dsh-vs-effective{margin:10px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a919e);overflow-wrap:anywhere}',
      '[data-dsh-vs] .dsh-vs-deps{display:flex;flex-direction:column}',
      '[data-dsh-vs] .dsh-vs-dep{display:flex;align-items:center;gap:10px;min-height:46px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}',
      '[data-dsh-vs] .dsh-vs-dep:first-child{border-top:0;padding-top:2px}',
      '[data-dsh-vs] .dsh-vs-dot{width:7px;height:7px;flex:none;border-radius:50%;background:var(--dsw-alias-state-success-primary,#31a36b)}',
      '[data-dsh-vs] .dsh-vs-dot.is-bad{background:var(--dsw-alias-state-error-primary,#e5484d)}',
      '[data-dsh-vs] .dsh-vs-dot.is-warn{background:var(--dsw-alias-state-warn-primary,#d89614)}',
      '[data-dsh-vs] .dsh-vs-dep-main{min-width:0;flex:1}',
      '[data-dsh-vs] .dsh-vs-dep-name{font-size:13px;line-height:18px}',
      '[data-dsh-vs] .dsh-vs-dep-detail{margin-top:1px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#8a919e);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '[data-dsh-vs] .dsh-vs-btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13px;text-decoration:none;cursor:pointer;white-space:nowrap}',
      '[data-dsh-vs] .dsh-vs-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
      '[data-dsh-vs] .dsh-vs-btn-sm{height:28px;padding:0 10px;font-size:12px}',
      '[data-dsh-vs] .dsh-vs-btn-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,#4f7cff);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '[data-dsh-vs] .dsh-vs-btn-primary:hover{background:var(--dsw-alias-button-primary-hover,#3f6be0)}',
      '[data-dsh-vs] .dsh-vs-btn:disabled{opacity:.5;cursor:default}',
      '[data-dsh-vs] .dsh-vs-textbtn{padding:0;border:0;background:transparent;color:var(--dsw-alias-brand-primary,#4f7cff);font:inherit;font-size:12px;cursor:pointer}',
      '[data-dsh-vs] .dsh-vs-textbtn:disabled{opacity:.5;cursor:default}',
      '[data-dsh-vs] .dsh-vs-footer{display:flex;align-items:center;gap:12px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}',
      '[data-dsh-vs] .dsh-vs-status{margin-left:auto;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a919e);text-align:right}',
      '[data-dsh-vs] .dsh-vs-status.is-error{color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '[data-dsh-vs] .dsh-vs-loading{padding:16px 0;color:var(--dsw-alias-label-tertiary,#8a919e)}',
      '@media(max-width:720px){[data-dsh-vs] .dsh-vs-grid{grid-template-columns:1fr}[data-dsh-vs] .dsh-vs-span-2{grid-column:auto}}',
    ].join('');

    function useInjectedStyle() {
      useEffect(() => {
        if (typeof document === 'undefined' || document.getElementById('dsh-vs-core-style')) return;
        const style = document.createElement('style');
        style.id = 'dsh-vs-core-style';
        style.textContent = CSS;
        document.head.appendChild(style);
      }, []);
    }

    function apiConfig() {
      const injected = globalThis.__DSH_VIDEO_STORYBOARD_SETTINGS__;
      if (!injected || typeof injected.url !== 'string') return null;
      const url = new URL(injected.url);
      const token = url.searchParams.get('token') || '';
      const base = url.pathname.replace(/\/+$/, '') + '/api';
      return { token: token, base: base };
    }

    async function apiCall(api, action, body) {
      const res = await fetch(api.base + action, {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        headers: body === undefined
          ? { 'x-settings-token': api.token }
          : { 'x-settings-token': api.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function formFromState(state) {
      const asr = state && state.asr ? state.asr : {};
      const video = state && state.video ? state.video : {};
      return {
        enabled: asr.enabled !== false,
        baseUrl: typeof asr.baseUrl === 'string' ? asr.baseUrl : '',
        model: typeof asr.model === 'string' ? asr.model : '',
        language: typeof asr.language === 'string' ? asr.language : '',
        hasKey: Boolean(asr.hasKey),
        keyFromEnv: Boolean(asr.keyFromEnv),
        effective: asr.effective || {},
        browserPort: video.browserPort ? String(video.browserPort) : '',
        launchBrowser: video.launchBrowser === true,
        cookies: typeof video.cookies === 'string' ? video.cookies : '',
        storyboardAuto: video.storyboardAuto !== false,
        /** Frame-extraction algorithm: `lnn` (default, CfC cut-point model) or `hsv`
         * (pure pixel differencing). Already normalized by the backend. */
        sceneDetector: video.sceneDetector === 'hsv' || video.sceneDetector === 'shadow'
          ? video.sceneDetector
          : 'lnn',
        /** Whether the bundled LNN model is usable (checked by the backend); when not, the
         * UI must explain it in a warning color. */
        lnnReady: Boolean(video.lnnModel && video.lnnModel.ready),
        lnnReason: (video.lnnModel && video.lnnModel.reason) || 'unknown reason',
        /**
         * `custom` is a **frontend-only virtual value**: the backend has no strategy by
         * that name. The test is "does tierMap contain any non-identity entry" - if yes it
         * is custom, otherwise fall back to the raw strategy value.
         */
        strategy: (() => {
          const m = video.tierMap && typeof video.tierMap === 'object' ? video.tierMap : {};
          return Object.keys(m).length ? 'custom' : (video.strategy || '');
        })(),
        /** Flattened into a complete 1..8 table (missing entries filled with identity), so
         * the UI can render eight dropdowns. */
        tierMap: (() => {
          const m = video.tierMap && typeof video.tierMap === 'object' ? video.tierMap : {};
          const out = {};
          for (let i = 1; i <= 8; i += 1) {
            const v = Number(m[i]);
            out[i] = Number.isInteger(v) && v >= 1 && v <= 8 ? v : i;
          }
          return out;
        })(),
        videoEnvOverrides: Array.isArray(video.envOverrides) ? video.envOverrides : [],
      };
    }

    function Toggle(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked,
        'aria-label': props.label,
        className: 'dsh-vs-toggle' + (props.checked ? ' is-on' : ''),
        onClick: () => props.onChange(!props.checked),
      }, h('span', { className: 'dsh-vs-toggle-knob' }));
    }

    function TextField(props) {
      return h('div', { className: 'dsh-vs-field' + (props.wide ? ' dsh-vs-span-2' : '') },
        h('span', { className: 'dsh-vs-label' }, props.label),
        h('input', {
          className: 'dsh-vs-input',
          type: props.type || 'text',
          value: props.value,
          placeholder: props.placeholder || '',
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => props.onChange(event.target.value),
          onBlur: props.onBlur ? () => props.onBlur() : undefined,
        }),
        props.hint ? h('span', { className: 'dsh-vs-hint' }, props.hint) : null,
      );
    }

    function depAction(check) {
      if (check.ok || !check.downloadUrl || !/^https:\/\//.test(check.downloadUrl)) return null;
      const label = check.downloadLabel || 'View';
      return h('a', {
        className: 'dsh-vs-btn dsh-vs-btn-sm',
        href: check.downloadUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, label);
    }

    /**
     * Tier strategy choices. `''` = not specified (auto-pick per material, or compact),
     * `custom` = frontend-only virtual value.
     *
     * Ordered from the largest cells down, matching what each label says - users search by
     * effect, not by name.
     */
    const STRATEGY_CHOICES = [
      ['', 'Auto - pick per material (default)'],
      ['full', 'Full size - one tier up per frame'],
      ['native', 'As computed - keep the tiers as computed (tier 1 untouched)'],
      ['standard', 'Standard - tier 1 compressed to half'],
      ['compact', 'Compact - one tier down per frame'],
      ['skim', 'Skim - everything at 1/8 size'],
      ['brief', 'One sheet - everything squeezed into a single image'],
      ['custom', 'Custom - per-tier mapping below'],
    ];

    /**
     * Frame-extraction algorithm choices. `lnn` is the default (listed first).
     * `shadow` is a debug tier (log-only, never changes boundaries); people who configured
     * it by hand still see it, but it is not offered: it solves nothing, only gathers
     * evidence.
     */
    const SCENE_CHOICES = [
      ['lnn', 'lnn - cut-point model (default)'],
      ['hsv', 'hsv - pixel differencing'],
    ];

    function SettingsTab() {
      useInjectedStyle();
      const [form, setForm] = useState(null);
      const [keyValue, setKeyValue] = useState('');
      const [clearKey, setClearKey] = useState(false);
      const [checks, setChecks] = useState([]);
      const [checking, setChecking] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const formRef = React.useRef(null);
      const keyValueRef = React.useRef('');
      const clearKeyRef = React.useRef(false);
      const firstRender = React.useRef(true);
      const saving = React.useRef(false);
      const pending = React.useRef(false);
      formRef.current = form;
      keyValueRef.current = keyValue;
      clearKeyRef.current = clearKey;

      async function runCheck(api) {
        const target = api || apiConfig();
        if (!target) {
          setError('Settings API not injected; restart DSH.');
          return;
        }
        setChecking(true);
        setError('');
        try {
          const data = await apiCall(target, '/check', {});
          setChecks(Array.isArray(data.checks) ? data.checks : []);
          setNotice('Environment check complete.');
        } catch (e) {
          setError(String(e && e.message ? e.message : e));
        } finally {
          setChecking(false);
        }
      }

      useEffect(() => {
        let cancelled = false;
        const api = apiConfig();
        if (!api) {
          setError('Settings API not injected; restart DSH.');
          return undefined;
        }
        apiCall(api, '/state').then(state => {
          if (cancelled) return;
          setForm(formFromState(state));
          void runCheck(api);
        }).catch(e => {
          if (cancelled) return;
          setError(String(e && e.message ? e.message : e));
        });
        return () => { cancelled = true; };
      }, []);

      function validationError(current) {
        const browserPort = current.browserPort === '' ? false : Number(current.browserPort);
        if (browserPort !== false
          && (!Number.isInteger(browserPort) || browserPort < 1 || browserPort > 65535)) {
          return 'Browser debug port must be an integer between 1 and 65535.';
        }
        return '';
      }

      async function save() {
        const current = formRef.current;
        if (!current) return;
        if (saving.current) {
          pending.current = true;
          return;
        }
        const api = apiConfig();
        if (!api) {
          setError('Settings API not injected; restart DSH.');
          return;
        }
        const invalid = validationError(current);
        if (invalid) {
          setError(invalid);
          setNotice('');
          return;
        }
        const submittedKey = keyValueRef.current;
        const submittedClear = clearKeyRef.current;
        saving.current = true;
        setError('');
        setNotice('');
        try {
          const asr = {
            enabled: current.enabled,
            baseUrl: current.baseUrl,
            model: current.model,
            language: current.language,
          };
          if (submittedKey.trim()) asr.key = submittedKey.trim();
          if (submittedClear) asr.clearKey = true;
          const custom = current.strategy === 'custom';
          const video = {
            browserPort: current.browserPort === '' ? false : Number(current.browserPort),
            launchBrowser: current.launchBrowser,
            cookies: current.cookies,
            storyboardAuto: current.storyboardAuto,
            sceneDetector: current.sceneDetector || 'lnn',
            /**
             * With custom, pin the strategy to `native` ("as computed from density") - the
             * mapping applies **after** the strategy, so the base must be untouched,
             * otherwise a user-set `1->3` shifts an already-shifted tier again. Without
             * custom, clear tierMap so a stale mapping cannot keep applying.
             */
            strategy: custom ? 'native' : (current.strategy || ''),
            tierMap: custom
              ? Object.fromEntries(Object.entries(current.tierMap || {})
                .map(([k, v]) => [Number(k), Number(v)])
                .filter(([k, v]) => k !== v))
              : {},
          };
          const state = await apiCall(api, '/save', { asr: asr, video: video });
          setForm(prev => prev ? {
            ...prev,
            hasKey: Boolean(state.asr && state.asr.hasKey),
            keyFromEnv: Boolean(state.asr && state.asr.keyFromEnv),
            effective: (state.asr && state.asr.effective) || prev.effective,
          } : formFromState(state));
          if (keyValueRef.current === submittedKey) setKeyValue('');
          if (submittedClear) setClearKey(false);
          setNotice('Saved automatically; takes effect on the next tool call.');
        } catch (e) {
          setError(String(e && e.message ? e.message : e));
        } finally {
          saving.current = false;
          if (pending.current) {
            pending.current = false;
            setTimeout(() => { void save(); }, 0);
          }
        }
      }

      useEffect(() => {
        if (!form) return undefined;
        if (firstRender.current) {
          firstRender.current = false;
          return undefined;
        }
        const timer = setTimeout(() => { void save(); }, 600);
        return () => clearTimeout(timer);
      }, [
        form && form.enabled,
        form && form.baseUrl,
        form && form.model,
        form && form.language,
        form && form.browserPort,
        form && form.launchBrowser,
        form && form.cookies,
        form && form.storyboardAuto,
        form && form.sceneDetector,
        /**
         * Tier strategy and the custom mapping belong here too - without them, changing a
         * dropdown only touched local state, the effect did not re-run -> `save()` never
         * called -> video config never written to disk (issue #97).
         * `tierMap` is an object and gets a fresh reference every render; putting it into
         * the dependency array directly would trigger autosave endlessly, so compare its
         * serialized value instead.
         */
        form && form.strategy,
        form && form.tierMap && JSON.stringify(form.tierMap),
      ]);

      if (!form) {
        return h('div', { 'data-dsh-vs': 'core', className: 'dsh-vs dsh-vs-loading' }, error || 'Loading settings...');
      }

      const keyHint = form.keyFromEnv
        ? 'Env var DSH_ASR_KEY takes precedence; a key saved here does not override it.'
        : form.hasKey
          ? 'Key saved; leave empty to keep it, tick below to delete.'
          : 'Local endpoints usually need none; write-only, never read back.';
      const visibleChecks = checks.filter(item => item.id !== 'browser');
      const optionalIds = { ytdlp: true, python: true, speech: true };

      return h('div', { 'data-dsh-vs': 'core', className: 'dsh-vs' },
        h('section', { className: 'dsh-vs-section' },
          h('div', { className: 'dsh-vs-section-head' },
            h('h3', { className: 'dsh-vs-section-title' }, 'Transcript'),
            h('div', { className: 'dsh-vs-inline' },
              h('span', { className: 'dsh-vs-hint' }, 'Auto transcription'),
              h(Toggle, {
                checked: form.enabled,
                label: 'Auto transcription',
                onChange: value => setForm(prev => ({ ...prev, enabled: value })),
              }),
            ),
          ),
          h('div', { className: 'dsh-vs-grid' },
            h(TextField, {
              label: 'Base URL',
              value: form.baseUrl,
              wide: true,
              placeholder: 'https://api.siliconflow.cn/v1',
              hint: 'OpenAI-compatible /audio/transcriptions endpoint; leave empty for the built-in default.',
              onChange: value => setForm(prev => ({ ...prev, baseUrl: value })),
            }),
            h(TextField, {
              label: 'Model',
              value: form.model,
              placeholder: 'FunAudioLLM/SenseVoiceSmall',
              onChange: value => setForm(prev => ({ ...prev, model: value })),
            }),
            h(TextField, {
              label: 'Language',
              value: form.language,
              placeholder: 'zh',
              onChange: value => setForm(prev => ({ ...prev, language: value })),
            }),
            h(TextField, {
              label: 'API Key',
              value: keyValue,
              type: 'password',
              wide: true,
              placeholder: form.hasKey ? 'Saved; leave empty to keep' : 'Optional',
              hint: keyHint,
              onChange: value => setKeyValue(value),
              onBlur: () => { if (keyValueRef.current.trim()) void save(); },
            }),
          ),
          form.hasKey
            ? h('label', { className: 'dsh-vs-check' },
                h('input', {
                  type: 'checkbox',
                  checked: clearKey,
                  onChange: event => {
                    const checked = event.target.checked;
                    clearKeyRef.current = checked;
                    setClearKey(checked);
                    void save();
                  },
                }),
                'Delete the saved key',
              )
            : null,
          form.effective && (form.effective.source || form.effective.baseUrl || form.effective.model)
            ? h('p', { className: 'dsh-vs-effective' },
                'Currently effective: ' + [form.effective.source, form.effective.baseUrl, form.effective.model]
                  .filter(Boolean).join(', '))
            : null,
        ),
        h('section', { className: 'dsh-vs-section' },
          h('div', { className: 'dsh-vs-section-head' },
            h('h3', { className: 'dsh-vs-section-title' }, 'Video & Browser'),
          ),
          h('div', { className: 'dsh-vs-grid' },
            h(TextField, {
              label: 'Browser debug port',
              value: form.browserPort,
              type: 'number',
              placeholder: '9333',
              hint: 'Leave empty to disable; Edge must be started with --remote-debugging-port.',
              onChange: value => setForm(prev => ({ ...prev, browserPort: value })),
            }),
            h('div', { className: 'dsh-vs-field' },
              h('span', { className: 'dsh-vs-label' }, 'Let the plugin open a browser'),
              h('div', { className: 'dsh-vs-inline' },
                h(Toggle, {
                  checked: form.launchBrowser,
                  label: 'Let the plugin open a browser',
                  onChange: value => setForm(prev => ({ ...prev, launchBrowser: value })),
                }),
                h('span', { className: 'dsh-vs-hint' }, form.launchBrowser ? 'allowed' : 'off by default'),
              ),
              h('span', { className: 'dsh-vs-hint' }, 'When off, only already-running browsers are used.'),
            ),
            h(TextField, {
              label: 'Cookies file',
              value: form.cookies,
              wide: true,
              placeholder: 'e.g. C:\\Users\\me\\.dsh\\cookies.txt',
              hint: 'Netscape cookies.txt for Bilibili/YouTube pages that need login; the DSH_VIDEO_COOKIES environment variable works too.',
              onChange: value => setForm(prev => ({ ...prev, cookies: value })),
            }),
            h('div', { className: 'dsh-vs-field' },
              h('span', { className: 'dsh-vs-label' }, 'Generate storyboard sheets automatically'),
              h('div', { className: 'dsh-vs-inline' },
                h(Toggle, {
                  checked: form.storyboardAuto,
                  label: 'Generate storyboard sheets automatically',
                  onChange: value => setForm(prev => ({ ...prev, storyboardAuto: value })),
                }),
                h('span', { className: 'dsh-vs-hint' }, form.storyboardAuto ? 'on' : 'off'),
              ),
              h('span', { className: 'dsh-vs-hint' }, 'When off, storyboard.auto=false; tools can still be called explicitly.'),
            ),
            h('div', { className: 'dsh-vs-field' },
              h('span', { className: 'dsh-vs-label' }, 'Frame-extraction algorithm'),
              h('select', {
                className: 'dsh-vs-input',
                value: form.sceneDetector,
                onChange: e => setForm(prev => ({ ...prev, sceneDetector: e.target.value })),
              },
              form.sceneDetector === 'shadow'
                ? h('option', { key: 'shadow', value: 'shadow' }, 'shadow - log only (debug)')
                : null,
              SCENE_CHOICES.map(([value, label]) => h('option', { key: value, value }, label))),
              h('span', { className: 'dsh-vs-hint' },
                'hsv derives cut points from pixel changes; lnn uses its own cut-point model.'),
              form.sceneDetector === 'lnn'
                ? h('span', {
                  className: 'dsh-vs-hint',
                  style: form.lnnReady ? null : { color: 'var(--dsw-alias-state-warn-primary,#d89614)' },
                }, form.lnnReady
                  ? 'The model ships bundled; no extra setup.'
                  : `Warning: model unavailable (${form.lnnReason}); hsv will be used in practice.`)
                : null,
            ),
            h('div', { className: 'dsh-vs-field' },
              h('span', { className: 'dsh-vs-label' }, 'Tier strategy'),
              h('select', {
                className: 'dsh-vs-input',
                value: form.strategy,
                onChange: e => setForm(prev => ({ ...prev, strategy: e.target.value })),
              }, STRATEGY_CHOICES.map(([value, label]) =>
                h('option', { key: value || 'auto', value }, label))),
              h('span', { className: 'dsh-vs-hint' },
                'The tier decides how much canvas one cell takes: tier 1 fills the canvas,'
                + ' tier 8 gets a 1/8 edge. This sets the default; a strategy passed'
                + ' explicitly in a call still wins.'),
            ),
            /**
             * The eight dropdowns only expand when "Custom" is selected.
             *
             * Left: the **computed tier**; right: which tier it actually lands on - not "how
             * big is cell i". With custom the strategy gets pinned to `native` (as computed
             * from density); otherwise the mapping would shift a tier that was already
             * bumped, and a user-set `1->3` would not land on the 3 they meant.
             */
            form.strategy === 'custom'
              ? h('div', { className: 'dsh-vs-field dsh-vs-span-2' },
                h('span', { className: 'dsh-vs-label' }, 'Per-tier mapping'),
                /**
                 * Fill-all: switch all eight entries to the same tier at once.
                 *
                 * That is exactly the "fixed size for every frame" trick - when all eight
                 * entries point at one tier, the density-derived tier is swallowed by the
                 * whole table and `cutFloor` cannot change sizes. **Deliberately not a
                 * separate option**: it is the same thing as per-tier custom, and one more
                 * concept would only suggest a capability that does not exist.
                 */
                h('label', { className: 'dsh-vs-field' },
                  h('span', { className: 'dsh-vs-label' }, 'Fill all tiers'),
                  h('select', {
                    className: 'dsh-vs-input',
                    defaultValue: '',
                    onChange: e => {
                      const v = Number(e.target.value);
                      if (v >= 1 && v <= 8) {
                        setForm(prev => ({
                          ...prev,
                          tierMap: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map(i => [i, v])),
                        }));
                      }
                      e.target.selectedIndex = 0;
                    },
                  },
                  h('option', { value: '' }, 'Set all to...'),
                  [1, 2, 3, 4, 5, 6, 7, 8].map(n =>
                    h('option', { key: n, value: String(n) }, `Tier ${n}`))),
                  h('span', { className: 'dsh-vs-hint' },
                    'All eight equal = cut density no longer affects size; cells stay the'
                    + ' same however dense or sparse the cuts. Cost: on sparsely cut videos a'
                    + ' small tier means few frames per sheet and a mostly empty canvas.'),
                ),
                h('div', { className: 'dsh-vs-grid' },
                  [1, 2, 3, 4, 5, 6, 7, 8].map(i => h('div', { className: 'dsh-vs-field', key: `tm${i}` },
                    h('span', { className: 'dsh-vs-label' }, `Tier ${i} ->`),
                    h('select', {
                      className: 'dsh-vs-input',
                      value: String(form.tierMap?.[i] ?? i),
                      onChange: e => setForm(prev => ({
                        ...prev,
                        tierMap: { ...(prev.tierMap || {}), [i]: Number(e.target.value) },
                      })),
                    }, [1, 2, 3, 4, 5, 6, 7, 8].map(n =>
                      h('option', { key: n, value: String(n) }, `Tier ${n}`)))))),
                h('span', { className: 'dsh-vs-hint' },
                  'Left: the computed tier; right: which tier it actually lands on. To make'
                  + ' everything larger, move every tier one step smaller; to tame fast cuts'
                  + ' only, set 5-8 all to 4.'),
              )
              : null,
          ),
          form.videoEnvOverrides.length
            ? h('p', { className: 'dsh-vs-effective' },
                'Env vars take precedence: ' + form.videoEnvOverrides.join(', ') + '; changes here will not override them.')
            : null,
        ),
        h('section', { className: 'dsh-vs-section' },
          h('div', { className: 'dsh-vs-section-head' },
            h('h3', { className: 'dsh-vs-section-title' }, 'Dependencies'),
            h('button', {
              type: 'button',
              className: 'dsh-vs-textbtn',
              disabled: checking,
              onClick: () => { setNotice(''); void runCheck(); },
            }, checking ? 'Checking...' : 'Recheck'),
          ),
          h('p', { className: 'dsh-vs-hint', style: { margin: '0 0 6px' } },
            'Missing entries get an official download button; the plugin never auto-installs or executes downloaded files.'),
          visibleChecks.length
            ? h('div', { className: 'dsh-vs-deps' }, visibleChecks.map(check =>
                h('div', { className: 'dsh-vs-dep', key: check.id },
                  h('span', {
                    className: 'dsh-vs-dot'
                      + (check.ok ? '' : optionalIds[check.id] ? ' is-warn' : ' is-bad'),
                  }),
                  h('div', { className: 'dsh-vs-dep-main' },
                    h('div', { className: 'dsh-vs-dep-name' }, check.label || check.id),
                    h('div', { className: 'dsh-vs-dep-detail', title: check.detail || '' }, check.detail || ''),
                  ),
                  depAction(check),
                )))
            : h('p', { className: 'dsh-vs-hint' }, checking ? 'Checking...' : 'Not checked yet.'),
        ),
        h('div', { className: 'dsh-vs-footer' },
          h('span', { className: 'dsh-vs-status' + (error ? ' is-error' : ''), role: 'status' },
            error || notice),
        ),
      );
    }

    function BundleConfig(props) {
      return props && props.view === 'page' ? h(SettingsTab) : null;
    }

    function apply(ctx) {
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-video-storyboard',
      }, BundleConfig));

      /**
       * **A dedicated entry in Settings** (wired the same way as see-now's "watch what you
       * watch").
       *
       * There used to be only `plugins.bundle.config`, reachable under "Plugins -> bundle
       * config" - users searching by name never found it, and community feedback was "did I
       * even install this plugin?". `settings.section` is one entry in the settings sidebar,
       * with `order` right next to see-now's 43.
       *
       * The data source is unchanged: `webserver/index-inject` already injects the tokenized
       * URL as a global (`__DSH_VIDEO_STORYBOARD_SETTINGS__`), so `apiConfig()` keeps working
       * inside this section and the host does not need to pass extra props.
       */
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'video-storyboard',
        order: 44,
        label: () => 'Video Storyboard',
      }, () => h(SettingsTab)));
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    return module.exports;
  },
});
