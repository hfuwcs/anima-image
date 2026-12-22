(() => {
    const EXT_KEY = 'anima_image';
    const PLUGIN_BASE = '/api/plugins/anima-bridge';

    function getCtx() {
        return globalThis.SillyTavern?.getContext?.() || null;
    }

    function getAuthHeaders(isJson = false) {
        const ctx = getCtx();
        const headers = typeof ctx?.getRequestHeaders === 'function'
            ? { ...ctx.getRequestHeaders() }
            : {};
        if (isJson) {
            headers['Content-Type'] = 'application/json';
        } else {
            delete headers['Content-Type'];
        }
        return headers;
    }

    function getSettings() {
        const ctx = getCtx();
        if (!ctx.extensionSettings[EXT_KEY]) {
            ctx.extensionSettings[EXT_KEY] = { global_hide_images: false };
        }
        return ctx.extensionSettings[EXT_KEY];
    }

    async function persistChat() {
        const ctx = getCtx();
        if (typeof ctx?.saveChat === 'function') {
            await ctx.saveChat();
        } else if (typeof ctx?.saveChatConditional === 'function') {
            await ctx.saveChatConditional();
        }
    }

    function getSafeChatId() {
        const ctx = getCtx();
        if (typeof ctx?.getCurrentChatId === 'function') {
            const id = ctx.getCurrentChatId();
            if (id) return String(id);
        }
        return String(ctx?.chatId || 'default_chat');
    }

    function isSafeImageUrl(url) {
        return typeof url === 'string'
            && /^\/user\/images\/[a-zA-Z0-9_./-]+$/.test(url)
            && !url.includes('..');
    }

    function getMessageStore(msg, create = false) {
        if (!msg) return null;
        if (create && (!msg.extra || typeof msg.extra !== 'object')) {
            msg.extra = {};
        }
        const existing = msg.extra?.[EXT_KEY];
        if (!existing) {
            if (!create) return null;
            msg.extra[EXT_KEY] = { collapsed: false, items: [] };
            return msg.extra[EXT_KEY];
        }
        if (!Array.isArray(existing.items)) existing.items = [];
        return existing;
    }

    function el(tag, attrs = {}, children = []) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else if (k === 'text') node.textContent = v;
            else if (k === 'value') node.value = v;
            else if (k === 'checked') node.checked = Boolean(v);
            else if (k === 'disabled') node.disabled = Boolean(v);
            else if (k.startsWith('on') && typeof v === 'function') {
                node.addEventListener(k.slice(2).toLowerCase(), v);
            } else {
                node.setAttribute(k, String(v));
            }
        }
        for (const child of children) {
            if (child) node.appendChild(child);
        }
        return node;
    }

    // ---- Render ảnh nhúng cuối tin nhắn ----
    function renderMessageGallery(mesEl, mesId) {
        const ctx = getCtx();
        const msg = ctx?.chat?.[mesId];
        const mesBlock = mesEl.querySelector('.mes_block');
        if (!mesBlock || !msg) return;

        const old = mesBlock.querySelector('.anima-msg-gallery');
        const store = getMessageStore(msg, false);
        if (!store || store.items.length === 0) {
            if (old) old.remove();
            return;
        }

        const settings = getSettings();
        const isHidden = Boolean(settings.global_hide_images || store.collapsed);

        const container = el('div', {
            className: `anima-msg-gallery${isHidden ? ' is-collapsed' : ''}`,
            'data-anima-mesid': String(mesId),
        });

        const labelText = settings.global_hide_images
            ? `${store.items.length} ảnh (đang ẩn toàn cục)`
            : `${store.items.length} ảnh`;

        const toggleBtn = el('button', {
            type: 'button',
            className: 'anima-mini-btn',
            text: store.collapsed ? 'Hiện' : 'Ẩn',
            disabled: Boolean(settings.global_hide_images),
            onClick: async () => {
                store.collapsed = !store.collapsed;
                await persistChat();
                renderMessageGallery(mesEl, mesId);
            },
        });

        const bar = el('div', { className: 'anima-msg-bar' }, [
            el('span', { className: 'anima-badge', text: `Anima · ${labelText}` }),
            el('div', { className: 'anima-bar-actions' }, [toggleBtn]),
        ]);
        container.appendChild(bar);

        if (!isHidden) {
            const grid = el('div', { className: 'anima-img-grid' });
            for (const item of store.items) {
                if (!isSafeImageUrl(item.image_url)) continue;

                const img = el('img', {
                    src: item.image_url,
                    alt: item.workflow_type || 'anima image',
                    loading: 'lazy',
                });
                const link = el('a', {
                    href: item.image_url,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    title: item.positive_prompt || '',
                }, [img]);

                const delBtn = el('button', {
                    type: 'button',
                    className: 'anima-mini-btn anima-danger',
                    text: 'Xóa',
                    onClick: async () => {
                        if (!confirm('Xóa ảnh này khỏi tin nhắn?')) return;
                        store.items = store.items.filter((x) => x.item_id !== item.item_id);
                        await persistChat();
                        renderMessageGallery(mesEl, mesId);
                    },
                });

                const meta = el('div', { className: 'anima-img-meta' }, [
                    el('span', {
                        className: 'anima-img-caption',
                        text: `${item.workflow_type === 'anima_snapref_v3' ? 'SnapRef' : 'T2I'} · seed ${item.seed}`,
                    }),
                    delBtn,
                ]);

                grid.appendChild(el('div', { className: 'anima-img-card' }, [link, meta]));
            }
            container.appendChild(grid);
        }

        if (old) old.replaceWith(container);
        else mesBlock.appendChild(container);
    }

    function decorateMessageEl(mesEl) {
        if (!mesEl) return;
        const mesIdAttr = mesEl.getAttribute('mesid');
        if (mesIdAttr === null || mesIdAttr === '') return;
        const mesId = Number(mesIdAttr);
        if (!Number.isInteger(mesId) || mesId < 0) return;

        const isUser = mesEl.getAttribute('is_user') === 'true';
        const isSystem = mesEl.getAttribute('is_system') === 'true';
        if (isUser || isSystem) return;

        const mesButtons = mesEl.querySelector('.mes_buttons');
        if (mesButtons && !mesButtons.querySelector('.anima-trigger-btn')) {
            const btn = el('div', {
                className: 'mes_button fa-solid fa-wand-magic-sparkles interactable anima-trigger-btn',
                title: 'Anima Image (Prototype)',
                tabindex: '0',
                role: 'button',
                onClick: (e) => {
                    e.stopPropagation();
                    openPreviewModal(mesId, mesEl);
                },
            });
            mesButtons.prepend(btn);
        }

        renderMessageGallery(mesEl, mesId);
    }

    function decorateAllMessages() {
        document.querySelectorAll('#chat .mes').forEach(decorateMessageEl);
    }

    let decorateTimer = null;
    function scheduleDecorate() {
        clearTimeout(decorateTimer);
        decorateTimer = setTimeout(decorateAllMessages, 80);
    }

    // ---- Lightweight Preview & Override Modal ----
    function openPreviewModal(mesId, mesEl) {
        const ctx = getCtx();
        const msg = ctx?.chat?.[mesId];
        if (!msg) return;

        // Xóa modal cũ nếu đang mở
        document.querySelector('.anima-modal-backdrop')?.remove();

        const previewSnippet = String(msg.mes || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        const defaultPos = `1girl, solo, test prototype scene, ${previewSnippet.slice(0, 60)}`;

        const workflowSelect = el('select', { className: 'text_pole' }, [
            el('option', { value: 'anima_t2i', text: 'Anima T2I' }),
            el('option', { value: 'anima_snapref_v3', text: 'Anima SnapRef v3' }),
        ]);
        const seedInput = el('input', { className: 'text_pole', type: 'number', value: '-1' });
        const widthInput = el('input', { className: 'text_pole', type: 'number', value: '512' });
        const heightInput = el('input', { className: 'text_pole', type: 'number', value: '320' });
        const posArea = el('textarea', { className: 'text_pole', rows: '3' });
        posArea.value = defaultPos;
        const negArea = el('textarea', { className: 'text_pole', rows: '2' });
        negArea.value = 'lowres, blurry';

        const statusLine = el('div', { className: 'anima-status', text: '' });
        const dryRunBox = el('pre', { className: 'anima-dryrun-box', hidden: 'true' });

        let busy = false;
        const backdrop = el('div', { className: 'anima-modal-backdrop' });

        const close = () => {
            if (busy) return;
            document.removeEventListener('keydown', onKeyDown);
            backdrop.remove();
        };
        const onKeyDown = (e) => {
            if (e.key === 'Escape') close();
        };
        document.addEventListener('keydown', onKeyDown);

        const buildPayload = () => ({
            chat_id: getSafeChatId(),
            workflow_type: workflowSelect.value,
            seed: Number(seedInput.value),
            width: Number(widthInput.value) || 512,
            height: Number(heightInput.value) || 320,
            steps: 4,
            cfg: 2.0,
            positive_prompt: posArea.value,
            negative_prompt: negArea.value,
        });

        const genBtn = el('button', { type: 'button', className: 'menu_button anima-primary', text: 'Generate' });
        const dryBtn = el('button', { type: 'button', className: 'menu_button', text: 'Dry-Run JSON' });
        const cancelBtn = el('button', { type: 'button', className: 'menu_button', text: 'Cancel', onClick: close });

        dryBtn.addEventListener('click', async () => {
            const payload = buildPayload();
            const text = JSON.stringify(payload, null, 2);
            dryRunBox.textContent = text;
            dryRunBox.hidden = false;
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(text);
                    statusLine.className = 'anima-status is-ok';
                    statusLine.textContent = 'Đã copy payload JSON vào clipboard (không gọi ComfyUI).';
                    return;
                }
            } catch {
                // Fallback bên dưới cho LAN HTTP không hỗ trợ clipboard API
            }
            statusLine.className = 'anima-status';
            statusLine.textContent = 'Đã hiển thị JSON bên dưới (copy thủ công trên HTTP LAN).';
        });

        genBtn.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            genBtn.disabled = true;
            cancelBtn.disabled = true;
            statusLine.className = 'anima-status';
            statusLine.textContent = 'Đang gửi tới /api/plugins/anima-bridge/generate ...';

            try {
                const payload = buildPayload();
                const res = await fetch(`${PLUGIN_BASE}/generate`, {
                    method: 'POST',
                    headers: getAuthHeaders(true),
                    body: JSON.stringify(payload),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data.ok) {
                    const errCode = data.error_type ? `[${data.error_type}] ` : '';
                    throw new Error(`${errCode}${data.error || `HTTP ${res.status}`}`);
                }

                const store = getMessageStore(msg, true);
                store.items.push({
                    item_id: globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random()}`,
                    scene_index: 1,
                    image_url: data.image_url,
                    created_at: data.created_at,
                    workflow_type: data.workflow_type,
                    characters: [],
                    refs_used: [],
                    snapref_params: null,
                    sampler: 'mock',
                    scheduler: 'mock',
                    cfg: data.cfg,
                    steps: data.steps,
                    seed: data.seed,
                    positive_prompt: data.positive_prompt,
                    negative_prompt: data.negative_prompt,
                });
                store.collapsed = false;
                await persistChat();

                renderMessageGallery(mesEl, mesId);
                busy = false;
                close();
            } catch (err) {
                statusLine.className = 'anima-status is-err';
                statusLine.textContent = `Lỗi: ${err.message || err}`;
                busy = false;
                genBtn.disabled = false;
                cancelBtn.disabled = false;
            }
        });

        const modal = el('div', { className: 'anima-modal' }, [
            el('div', { className: 'anima-modal-header' }, [
                el('strong', { text: `Anima Image Prototype — Message #${mesId}` }),
            ]),
            el('div', { className: 'anima-modal-body' }, [
                el('div', { className: 'anima-snippet', text: previewSnippet || '(Tin nhắn rỗng)' }),
                el('div', { className: 'anima-row' }, [
                    el('label', {}, [el('span', { text: 'Workflow' }), workflowSelect]),
                    el('label', {}, [el('span', { text: 'Seed (-1 = random)' }), seedInput]),
                    el('label', {}, [el('span', { text: 'Width' }), widthInput]),
                    el('label', {}, [el('span', { text: 'Height' }), heightInput]),
                ]),
                el('label', { className: 'anima-field' }, [el('span', { text: 'POSITIVE Prompt' }), posArea]),
                el('label', { className: 'anima-field' }, [el('span', { text: 'NEGATIVE Prompt' }), negArea]),
                statusLine,
                dryRunBox,
            ]),
            el('div', { className: 'anima-modal-footer' }, [dryBtn, cancelBtn, genBtn]),
        ]);

        backdrop.appendChild(modal);
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });
        document.body.appendChild(backdrop);
    }

    // ---- Extension Settings Panel ----
    async function mountSettingsPanel() {
        const host = document.querySelector('#extensions_settings2')
            || document.querySelector('#extensions_settings');
        if (!host || host.querySelector('#anima-image-settings')) return;

        const settings = getSettings();
        const urlInput = el('input', {
            type: 'text',
            className: 'text_pole',
            placeholder: 'http://127.0.0.1:8188',
            value: 'http://127.0.0.1:8188',
        });
        const statusEl = el('div', { className: 'anima-status', text: 'Chưa kiểm tra kết nối.' });

        const globalHideCheckbox = el('input', {
            type: 'checkbox',
            checked: Boolean(settings.global_hide_images),
            onChange: () => {
                settings.global_hide_images = globalHideCheckbox.checked;
                getCtx()?.saveSettingsDebounced?.();
                decorateAllMessages();
            },
        });

        const saveBtn = el('button', {
            type: 'button',
            className: 'menu_button',
            text: 'Lưu Target URL',
            onClick: async () => {
                statusEl.className = 'anima-status';
                statusEl.textContent = 'Đang lưu...';
                try {
                    const res = await fetch(`${PLUGIN_BASE}/config/credentials`, {
                        method: 'POST',
                        headers: getAuthHeaders(true),
                        body: JSON.stringify({ target_url: urlInput.value.trim() }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    urlInput.value = data.target_url;
                    statusEl.className = 'anima-status is-ok';
                    statusEl.textContent = `Đã lưu: ${data.target_url}`;
                } catch (err) {
                    statusEl.className = 'anima-status is-err';
                    statusEl.textContent = `Lưu thất bại: ${err.message}`;
                }
            },
        });

        const testBtn = el('button', {
            type: 'button',
            className: 'menu_button',
            text: 'Test Connection',
            onClick: async () => {
                statusEl.className = 'anima-status';
                statusEl.textContent = 'Đang gọi /health ...';
                try {
                    const res = await fetch(`${PLUGIN_BASE}/health`, {
                        method: 'GET',
                        headers: getAuthHeaders(false),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data.ok) {
                        const code = data.error_type ? `[${data.error_type}] ` : '';
                        throw new Error(`${code}${data.error || `HTTP ${res.status}`}`);
                    }
                    const devName = data.system_stats?.devices?.[0]?.name || 'OK';
                    statusEl.className = 'anima-status is-ok';
                    statusEl.textContent = `Kết nối OK (${data.status}) · ${devName}`;
                } catch (err) {
                    statusEl.className = 'anima-status is-err';
                    statusEl.textContent = `Lỗi kết nối: ${err.message}`;
                }
            },
        });

        const drawer = el('div', { id: 'anima-image-settings', className: 'extension_container' }, [
            el('div', { className: 'inline-drawer' }, [
                el('div', { className: 'inline-drawer-toggle inline-drawer-header' }, [
                    el('b', { text: 'Anima Image (Prototype)' }),
                    el('div', { className: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' }),
                ]),
                el('div', { className: 'inline-drawer-content anima-settings-body' }, [
                    el('label', { className: 'anima-field' }, [
                        el('span', { text: 'ComfyUI Target URL (Mock hoặc Colab)' }),
                        urlInput,
                    ]),
                    el('div', { className: 'anima-settings-actions' }, [saveBtn, testBtn]),
                    statusEl,
                    el('label', { className: 'anima-checkbox-row' }, [
                        globalHideCheckbox,
                        el('span', { text: 'Ẩn toàn bộ ảnh Anima trong khung chat' }),
                    ]),
                ]),
            ]),
        ]);
        host.appendChild(drawer);

        // Nạp target_url hiện tại từ server plugin (nếu plugin đã bật)
        try {
            const res = await fetch(`${PLUGIN_BASE}/config`, {
                method: 'GET',
                headers: getAuthHeaders(false),
            });
            if (res.ok) {
                const cfg = await res.json();
                if (cfg?.target_url) urlInput.value = cfg.target_url;
            } else if (res.status === 404) {
                statusEl.className = 'anima-status is-err';
                statusEl.textContent = 'Chưa thấy /api/plugins/anima-bridge (kiểm tra plugins/ và enableServerPlugins).';
            }
        } catch {
            // Bỏ qua nếu server chưa phản hồi lúc init
        }
    }

    function init() {
        const ctx = getCtx();
        if (!ctx) {
            setTimeout(init, 250);
            return;
        }

        mountSettingsPanel();
        scheduleDecorate();

        const ev = ctx.eventSource;
        const types = ctx.eventTypes || ctx.event_types || {};
        const eventsToBind = [
            types.CHAT_CHANGED,
            types.CHARACTER_MESSAGE_RENDERED,
            types.MESSAGE_UPDATED,
            types.MESSAGE_EDITED,
            types.MESSAGE_SWIPED,
            types.MESSAGE_DELETED,
            types.MORE_MESSAGES_LOADED,
            types.APP_READY,
        ].filter(Boolean);

        if (ev?.on) {
            for (const eventName of eventsToBind) {
                ev.on(eventName, () => {
                    mountSettingsPanel();
                    scheduleDecorate();
                });
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();