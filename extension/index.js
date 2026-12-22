(() => {
    const EXT_KEY = 'anima_image';
    const PLUGIN_BASE = '/api/plugins/anima-bridge';
    const MAX_REF_BYTES = 10 * 1024 * 1024;

    const CHECKPOINTS = [
        'anima-aesthetic-v1.1.safetensors',
        'Anima-2.9B-preview-v1.safetensors',
        'AnimaYume_v15_base.safetensors',
        'anima-base-v1.0.safetensors',
    ];

    const DEFAULT_NEGATIVE_PROMPT = [
        'worst quality, low quality, artist name, blurry, jpeg artifacts, chromatic aberration,',
        'bad anatomy, extra fingers, deformed hands, watermark, signature, text,',
        '3d, photorealistic, bad proportions, cropped leg',
    ].join(' ');

    let editingState = null;
    let initialized = false;
    let fieldSeq = 0;

    function getCtx() {
        return globalThis.SillyTavern?.getContext?.() || null;
    }

    function getAuthHeaders(isJson = false) {
        const ctx = getCtx();
        const headers = typeof ctx?.getRequestHeaders === 'function'
            ? { ...ctx.getRequestHeaders() }
            : {};
        if (isJson) headers['Content-Type'] = 'application/json';
        else delete headers['Content-Type'];
        return headers;
    }

    function getSettings() {
        const ctx = getCtx();
        if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
            ctx.extensionSettings[EXT_KEY] = {};
        }
        const s = ctx.extensionSettings[EXT_KEY];
        if (typeof s.global_hide_images !== 'boolean') s.global_hide_images = false;
        if (!CHECKPOINTS.includes(s.active_checkpoint)) s.active_checkpoint = CHECKPOINTS[0];
        if (typeof s.default_negative_prompt !== 'string') s.default_negative_prompt = DEFAULT_NEGATIVE_PROMPT;
        if (!Array.isArray(s.characters)) s.characters = [];
        return s;
    }

    function saveSettings() {
        getCtx()?.saveSettingsDebounced?.();
    }

    async function persistChat() {
        const ctx = getCtx();
        if (typeof ctx?.saveChat === 'function') await ctx.saveChat();
        else if (typeof ctx?.saveChatConditional === 'function') await ctx.saveChatConditional();
    }

    function getSafeChatId() {
        const ctx = getCtx();
        if (typeof ctx?.getCurrentChatId === 'function') {
            const id = ctx.getCurrentChatId();
            if (id) return String(id);
        }
        return String(ctx?.chatId || 'default_chat');
    }

    function slugify(value) {
        return String(value || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[đĐ]/g, 'd')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 48);
    }

    function isSafeImageUrl(url) {
        return typeof url === 'string'
            && /^\/user\/images\/[a-zA-Z0-9_./-]+$/.test(url)
            && !url.includes('..');
    }

    function isSafeRefUrl(filename) {
        return typeof filename === 'string'
            && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(filename)
            && !filename.includes('..');
    }

    function getMessageStore(msg, create = false) {
        if (!msg) return null;
        if (create && (!msg.extra || typeof msg.extra !== 'object')) msg.extra = {};
        const existing = msg.extra?.[EXT_KEY];
        if (!existing) {
            if (!create) return null;
            msg.extra[EXT_KEY] = { collapsed: false, items: [] };
            return msg.extra[EXT_KEY];
        }
        if (!Array.isArray(existing.items)) existing.items = [];
        return existing;
    }

    function fileToDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('Không đọc được file ảnh'));
            reader.readAsDataURL(file);
        });
    }

    function el(tag, attrs = {}, children = []) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else if (k === 'text') node.textContent = v;
            else if (k === 'value') node.value = v;
            else if (k === 'checked') node.checked = Boolean(v);
            else if (k === 'disabled') node.disabled = Boolean(v);
            else if (k === 'selected') node.selected = Boolean(v);
            else if (k === 'hidden') node.hidden = Boolean(v);
            else if (k === 'multiple') node.multiple = Boolean(v);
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

    function makeField(labelText, control, className = 'anima-field') {
        const id = control.id || `anima-field-${++fieldSeq}`;
        control.id = id;
        return el('div', { className }, [
            el('label', { for: id, text: labelText }),
            control,
        ]);
    }

    function makeCheckboxRow(labelText, checkbox) {
        const id = checkbox.id || `anima-field-${++fieldSeq}`;
        checkbox.id = id;
        return el('div', { className: 'anima-checkbox-row' }, [
            checkbox,
            el('label', { for: id, text: labelText }),
        ]);
    }

    function getStCharacters() {
        const list = getCtx()?.characters;
        return Array.isArray(list) ? list : [];
    }

    function getStCardByAvatar(avatar) {
        if (!avatar) return null;
        return getStCharacters().find((c) => c?.avatar === avatar) || null;
    }

    function getActiveCardAvatar() {
        const rawIdx = getCtx()?.characterId;
        if (rawIdx === undefined || rawIdx === null || rawIdx === '') return null;
        const idx = Number(rawIdx);
        return Number.isInteger(idx) ? (getStCharacters()[idx]?.avatar || null) : null;
    }

    function extractCardDefinition(card) {
        if (!card) return '';
        const desc = String(card.description ?? card.data?.description ?? '').trim();
        const pers = String(card.personality ?? card.data?.personality ?? '').trim();
        return [desc, pers].filter(Boolean).join('\n\n');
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

        container.appendChild(el('div', { className: 'anima-msg-bar' }, [
            el('span', { className: 'anima-badge', text: `Anima · ${labelText}` }),
            el('div', { className: 'anima-bar-actions' }, [toggleBtn]),
        ]));

        if (!isHidden) {
            const grid = el('div', { className: 'anima-img-grid' });
            for (const item of store.items) {
                if (!isSafeImageUrl(item.image_url)) continue;
                const link = el('a', {
                    href: item.image_url,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    title: item.positive_prompt || '',
                }, [el('img', { src: item.image_url, alt: item.workflow_type || 'anima image', loading: 'lazy' })]);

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

                grid.appendChild(el('div', { className: 'anima-img-card' }, [
                    link,
                    el('div', { className: 'anima-img-meta' }, [
                        el('span', {
                            className: 'anima-img-caption',
                            text: `${item.workflow_type === 'anima_snapref_v3' ? 'SnapRef' : 'T2I'} · seed ${item.seed}`,
                        }),
                        delBtn,
                    ]),
                ]));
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
        if (mesEl.getAttribute('is_user') === 'true' || mesEl.getAttribute('is_system') === 'true') return;

        const mesButtons = mesEl.querySelector('.mes_buttons');
        if (mesButtons && !mesButtons.querySelector('.anima-trigger-btn')) {
            mesButtons.prepend(el('div', {
                className: 'mes_button fa-solid fa-wand-magic-sparkles interactable anima-trigger-btn',
                title: 'Anima Image',
                tabindex: '0',
                role: 'button',
            }));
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

    // ---- Preview Modal ----
    function openPreviewModal(mesId, mesEl) {
        const ctx = getCtx();
        const msg = ctx?.chat?.[mesId];
        if (!msg) {
            console.error('[anima-image] Không tìm thấy message trong ctx.chat', {
                mesId,
                chatLen: ctx?.chat?.length,
            });
            alert(`[Anima Image] Không tìm thấy dữ liệu tin nhắn #${mesId}.`);
            return;
        }
        document.querySelector('.anima-modal-backdrop')?.remove();

        const settings = getSettings();
        const previewSnippet = String(msg.mes || '').replace(/\s+/g, ' ').trim().slice(0, 140);

        const workflowSelect = el('select', { className: 'text_pole' }, [
            el('option', { value: 'anima_t2i', text: 'Anima T2I' }),
            el('option', { value: 'anima_snapref_v3', text: 'Anima SnapRef v3' }),
        ]);
        const seedInput = el('input', { className: 'text_pole', type: 'number', value: '-1' });
        const widthInput = el('input', { className: 'text_pole', type: 'number', value: '512' });
        const heightInput = el('input', { className: 'text_pole', type: 'number', value: '320' });
        const posArea = el('textarea', { className: 'text_pole', rows: '3' });
        posArea.value = `1girl, solo, test prototype scene, ${previewSnippet.slice(0, 60)}`;
        const negArea = el('textarea', { className: 'text_pole', rows: '2' });
        negArea.value = settings.default_negative_prompt || DEFAULT_NEGATIVE_PROMPT;

        const statusLine = el('div', { className: 'anima-status', text: '' });
        const dryRunBox = el('pre', { className: 'anima-dryrun-box', hidden: true });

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
            steps: 30,
            cfg: workflowSelect.value === 'anima_snapref_v3' ? 2.3 : 4.0,
            sampler: workflowSelect.value === 'anima_snapref_v3' ? 'euler_ancestral_cfg_pp' : 'hybrid',
            scheduler: 'beta',
            positive_prompt: posArea.value,
            negative_prompt: negArea.value,
        });

        const genBtn = el('button', { type: 'button', className: 'menu_button anima-primary', text: 'Generate' });
        const dryBtn = el('button', { type: 'button', className: 'menu_button', text: 'Dry-Run JSON' });
        const cancelBtn = el('button', { type: 'button', className: 'menu_button', text: 'Cancel', onClick: close });

        dryBtn.addEventListener('click', async () => {
            const text = JSON.stringify(buildPayload(), null, 2);
            dryRunBox.textContent = text;
            dryRunBox.hidden = false;
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(text);
                    statusLine.className = 'anima-status is-ok';
                    statusLine.textContent = 'Đã copy payload JSON vào clipboard.';
                    return;
                }
            } catch {
                // Fallback cho LAN HTTP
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
                console.debug('[anima-image] generate', payload);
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
                    refs_used: data.refs_used || [],
                    snapref_params: data.snapref_params || null,
                    sampler: data.sampler,
                    scheduler: data.scheduler,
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

        backdrop.appendChild(el('div', { className: 'anima-modal' }, [
            el('div', { className: 'anima-modal-header' }, [
                el('strong', { text: `Anima Image — Message #${mesId}` }),
            ]),
            el('div', { className: 'anima-modal-body' }, [
                el('div', { className: 'anima-snippet', text: previewSnippet || '(Tin nhắn rỗng)' }),
                el('div', { className: 'anima-row' }, [
                    makeField('Workflow', workflowSelect),
                    makeField('Seed (-1 = random)', seedInput),
                    makeField('Width', widthInput),
                    makeField('Height', heightInput),
                ]),
                makeField('POSITIVE Prompt', posArea),
                makeField('NEGATIVE Prompt', negArea),
                statusLine,
                dryRunBox,
            ]),
            el('div', { className: 'anima-modal-footer' }, [dryBtn, cancelBtn, genBtn]),
        ]));
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });
        document.body.appendChild(backdrop);
    }

    // ---- Character Registry UI (với binding ST Card) ----
    async function deleteRefFileOnServer(filename) {
        if (!isSafeRefUrl(filename)) return;
        await fetch(`${PLUGIN_BASE}/refs/${encodeURIComponent(filename)}`, {
            method: 'DELETE',
            headers: getAuthHeaders(false),
        }).catch(() => {});
    }

    function renderCharacterRegistry(host) {
        host.textContent = '';
        const settings = getSettings();
        const list = settings.characters;
        const statusEl = el('div', { className: 'anima-status', text: '' });

        host.appendChild(el('div', { className: 'anima-section-header' }, [
            el('strong', { text: `Character Registry (${list.length})` }),
            el('button', {
                type: 'button',
                className: 'anima-mini-btn',
                text: '+ Thêm nhân vật',
                onClick: () => {
                    editingState = {
                        isNew: true,
                        originalId: null,
                        draft: {
                            id: '',
                            name: '',
                            st_avatar: '',
                            aliases: [],
                            identity_tags: '',
                            character_definition: '',
                            style_tags: '',
                            refs: [],
                        },
                    };
                    renderCharacterRegistry(host);
                },
            }),
        ]));

        if (list.length === 0) {
            host.appendChild(el('div', {
                className: 'anima-muted',
                text: 'Chưa có nhân vật nào. Bấm "+ Thêm nhân vật" để nhập.',
            }));
        } else {
            const listEl = el('div', { className: 'anima-char-list' });
            for (const ch of list) {
                const refCount = Array.isArray(ch.refs) ? ch.refs.length : 0;
                const linkedCard = ch.st_avatar ? getStCardByAvatar(ch.st_avatar) : null;
                const linkLabel = ch.st_avatar
                    ? (linkedCard ? `card: ${linkedCard.name}` : 'card: không còn tồn tại')
                    : 'chưa gắn card';

                listEl.appendChild(el('div', { className: 'anima-char-row' }, [
                    el('div', { className: 'anima-char-info' }, [
                        el('span', { className: 'anima-char-name', text: ch.name || ch.id }),
                        el('span', { className: 'anima-char-sub', text: `${ch.id} · ${refCount} ref · ${linkLabel}` }),
                    ]),
                    el('div', { className: 'anima-bar-actions' }, [
                        el('button', {
                            type: 'button',
                            className: 'anima-mini-btn',
                            text: 'Sửa',
                            onClick: () => {
                                editingState = {
                                    isNew: false,
                                    originalId: ch.id,
                                    draft: {
                                        ...ch,
                                        st_avatar: ch.st_avatar || '',
                                        aliases: Array.isArray(ch.aliases) ? [...ch.aliases] : [],
                                        refs: Array.isArray(ch.refs) ? ch.refs.map((r) => ({ ...r })) : [],
                                    },
                                };
                                renderCharacterRegistry(host);
                            },
                        }),
                        el('button', {
                            type: 'button',
                            className: 'anima-mini-btn anima-danger',
                            text: 'Xóa',
                            onClick: async () => {
                                if (!confirm(`Xóa nhân vật "${ch.name}" và các ảnh ref đi kèm?`)) return;
                                for (const r of (ch.refs || [])) {
                                    await deleteRefFileOnServer(r.filename);
                                }
                                settings.characters = settings.characters.filter((x) => x.id !== ch.id);
                                if (editingState?.originalId === ch.id) editingState = null;
                                saveSettings();
                                renderCharacterRegistry(host);
                            },
                        }),
                    ]),
                ]));
            }
            host.appendChild(listEl);
        }

        if (!editingState) return;

        const d = editingState.draft;
        const nameInput = el('input', { type: 'text', className: 'text_pole', placeholder: 'vd: Natsumi Hasegawa', value: d.name });
        const idInput = el('input', { type: 'text', className: 'text_pole', placeholder: 'tự tạo từ tên nếu để trống', value: d.id });
        const aliasesInput = el('input', { type: 'text', className: 'text_pole', placeholder: 'Natsumi, Nat (phân cách bởi dấu phẩy)', value: (d.aliases || []).join(', ') });
        const identityArea = el('textarea', { className: 'text_pole', rows: '2', placeholder: 'Chỉ đặc điểm cơ thể/tóc/mắt/tai bất biến (KHÔNG trang phục)' });
        identityArea.value = d.identity_tags || '';
        const defArea = el('textarea', { className: 'text_pole', rows: '3', placeholder: 'Paste định nghĩa nhân vật từ thẻ hoặc bấm "Nạp từ Card"' });
        defArea.value = d.character_definition || '';
        const styleArea = el('textarea', { className: 'text_pole', rows: '2', placeholder: 'vd: (@dishwasher1910:1.4), (@momoko \\(momopoco\\):1.4)' });
        styleArea.value = d.style_tags || '';

        const activeAvatar = getActiveCardAvatar();
        const cardSelect = el('select', { className: 'text_pole' }, [
            el('option', { value: '', text: '(Không liên kết card — NPC / thủ công)', selected: !d.st_avatar }),
            ...getStCharacters().map((c) => el('option', {
                value: c.avatar,
                text: `${c.name} (${c.avatar})${c.avatar === activeAvatar ? ' [đang mở]' : ''}`,
                selected: d.st_avatar === c.avatar,
            })),
        ]);

        const pullFromCard = (overwrite = false) => {
            const card = getStCardByAvatar(cardSelect.value);
            if (!card) return;
            if (overwrite || !nameInput.value.trim()) nameInput.value = card.name || '';
            if (overwrite || !idInput.value.trim()) idInput.value = slugify(card.name || '');
            const defText = extractCardDefinition(card);
            if (defText && (overwrite || !defArea.value.trim())) defArea.value = defText;
        };

        cardSelect.addEventListener('change', () => {
            d.st_avatar = cardSelect.value;
            if (cardSelect.value) pullFromCard(false);
        });

        const pullCardBtn = el('button', {
            type: 'button',
            className: 'anima-mini-btn',
            text: 'Nạp từ Card',
            onClick: () => {
                if (!cardSelect.value) {
                    statusEl.className = 'anima-status is-err';
                    statusEl.textContent = 'Hãy chọn 1 ST Card trước.';
                    return;
                }
                pullFromCard(true);
                statusEl.className = 'anima-status is-ok';
                statusEl.textContent = 'Đã nạp mô tả từ ST Card (bấm "Lưu nhân vật" để lưu).';
            },
        });

        const syncDraftText = () => {
            d.st_avatar = cardSelect.value || '';
            d.name = nameInput.value.trim();
            d.id = slugify(idInput.value.trim());
            d.aliases = aliasesInput.value.split(',').map((s) => s.trim()).filter(Boolean);
            d.identity_tags = identityArea.value.trim();
            d.character_definition = defArea.value.trim();
            d.style_tags = styleArea.value.trim();
        };

        const refsContainer = el('div', { className: 'anima-ref-list' });
        const renderRefs = () => {
            refsContainer.textContent = '';
            for (const ref of d.refs) {
                if (!isSafeRefUrl(ref.filename)) continue;
                const noteInput = el('input', {
                    type: 'text',
                    className: 'text_pole',
                    placeholder: 'wearing_note: mô tả ngắn trang phục trong ảnh ref',
                    'aria-label': 'wearing_note',
                    value: ref.wearing_note || '',
                    onInput: (e) => {
                        ref.wearing_note = e.target.value;
                    },
                });
                const styleChk = el('input', {
                    type: 'checkbox',
                    checked: Boolean(ref.has_target_style),
                    onChange: (e) => {
                        ref.has_target_style = e.target.checked;
                    },
                });
                refsContainer.appendChild(el('div', { className: 'anima-ref-card' }, [
                    el('img', {
                        src: `${PLUGIN_BASE}/refs/${encodeURIComponent(ref.filename)}`,
                        alt: ref.ref_id,
                        className: 'anima-ref-thumb',
                    }),
                    el('div', { className: 'anima-ref-fields' }, [
                        el('div', { className: 'anima-ref-head' }, [
                            el('span', { className: 'anima-char-sub', text: ref.ref_id }),
                            el('button', {
                                type: 'button',
                                className: 'anima-mini-btn anima-danger',
                                text: 'Xóa',
                                onClick: async () => {
                                    if (!confirm('Xóa ảnh ref này?')) return;
                                    await deleteRefFileOnServer(ref.filename);
                                    d.refs = d.refs.filter((r) => r.filename !== ref.filename);
                                    if (!editingState.isNew) {
                                        const existing = settings.characters.find((c) => c.id === editingState.originalId);
                                        if (existing) {
                                            existing.refs = existing.refs.filter((r) => r.filename !== ref.filename);
                                            saveSettings();
                                        }
                                    }
                                    renderRefs();
                                },
                            }),
                        ]),
                        noteInput,
                        makeCheckboxRow('Có sẵn target style', styleChk),
                    ]),
                ]));
            }
        };
        renderRefs();

        const fileInput = el('input', {
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp',
            multiple: true,
            onChange: async () => {
                syncDraftText();
                const files = Array.from(fileInput.files || []);
                fileInput.value = '';
                for (const file of files) {
                    if (file.size > MAX_REF_BYTES) {
                        statusEl.className = 'anima-status is-err';
                        statusEl.textContent = `${file.name} vượt quá 10 MB.`;
                        continue;
                    }
                    statusEl.className = 'anima-status';
                    statusEl.textContent = `Đang tải lên ${file.name}...`;
                    try {
                        const dataUrl = await fileToDataUrl(file);
                        const prefix = slugify(d.id || d.name || 'ref') || 'ref';
                        const res = await fetch(`${PLUGIN_BASE}/refs/upload`, {
                            method: 'POST',
                            headers: getAuthHeaders(true),
                            body: JSON.stringify({ prefix, data_url: dataUrl }),
                        });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                        d.refs.push({
                            ref_id: data.ref_id,
                            filename: data.filename,
                            wearing_note: '',
                            has_target_style: true,
                        });
                        renderRefs();
                        statusEl.className = 'anima-status is-ok';
                        statusEl.textContent = `Đã upload ref: ${data.filename}`;
                    } catch (err) {
                        statusEl.className = 'anima-status is-err';
                        statusEl.textContent = `Upload thất bại: ${err.message}`;
                    }
                }
            },
        });

        host.appendChild(el('div', { className: 'anima-char-editor' }, [
            el('strong', { text: editingState.isNew ? 'Thêm nhân vật mới' : `Chỉnh sửa: ${editingState.originalId}` }),
            el('div', { className: 'anima-card-bind-row' }, [
                makeField('Liên kết ST Card (tùy chọn)', cardSelect),
                pullCardBtn,
            ]),
            makeField('Tên nhân vật', nameInput),
            makeField('Slug ID', idInput),
            makeField('Aliases (phân cách dấu phẩy)', aliasesInput),
            makeField('Identity tags (bất biến, KHÔNG đồ)', identityArea),
            makeField('Character definition', defArea),
            makeField('Style tags (tùy chọn)', styleArea),
            makeField('Upload ảnh Ref (PNG/JPG/WebP ≤ 10MB)', fileInput),
            refsContainer,
            statusEl,
            el('div', { className: 'anima-settings-actions' }, [
                el('button', {
                    type: 'button',
                    className: 'menu_button anima-primary',
                    text: 'Lưu nhân vật',
                    onClick: () => {
                        syncDraftText();
                        if (!d.name) {
                            statusEl.className = 'anima-status is-err';
                            statusEl.textContent = 'Cần nhập tên nhân vật.';
                            return;
                        }
                        if (!d.id) d.id = slugify(d.name);
                        if (!d.id) {
                            statusEl.className = 'anima-status is-err';
                            statusEl.textContent = 'Slug ID không hợp lệ.';
                            return;
                        }
                        const conflict = settings.characters.find(
                            (c) => c.id === d.id && c.id !== editingState.originalId,
                        );
                        if (conflict) {
                            statusEl.className = 'anima-status is-err';
                            statusEl.textContent = `ID "${d.id}" đã tồn tại.`;
                            return;
                        }
                        const record = { ...d };
                        if (editingState.isNew) {
                            settings.characters.push(record);
                        } else {
                            const idx = settings.characters.findIndex((c) => c.id === editingState.originalId);
                            if (idx >= 0) settings.characters[idx] = record;
                            else settings.characters.push(record);
                        }
                        saveSettings();
                        editingState = null;
                        renderCharacterRegistry(host);
                    },
                }),
                el('button', {
                    type: 'button',
                    className: 'menu_button',
                    text: 'Đóng',
                    onClick: () => {
                        editingState = null;
                        renderCharacterRegistry(host);
                    },
                }),
            ]),
        ]));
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

        const ckptSelect = el('select', {
            className: 'text_pole',
            onChange: () => {
                settings.active_checkpoint = ckptSelect.value;
                saveSettings();
            },
        }, CHECKPOINTS.map((name) => el('option', {
            value: name,
            text: name,
            selected: settings.active_checkpoint === name,
        })));

        const negInput = el('textarea', {
            className: 'text_pole',
            rows: '2',
            onChange: () => {
                settings.default_negative_prompt = negInput.value.trim();
                saveSettings();
            },
        });
        negInput.value = settings.default_negative_prompt;

        const globalHideCheckbox = el('input', {
            type: 'checkbox',
            checked: Boolean(settings.global_hide_images),
            onChange: () => {
                settings.global_hide_images = globalHideCheckbox.checked;
                saveSettings();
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

        const charHost = el('div', { className: 'anima-char-section' });
        renderCharacterRegistry(charHost);

        host.appendChild(el('div', { id: 'anima-image-settings', className: 'extension_container' }, [
            el('div', { className: 'inline-drawer' }, [
                el('div', { className: 'inline-drawer-toggle inline-drawer-header' }, [
                    el('b', { text: 'Anima Image (v0.2a)' }),
                    el('div', { className: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' }),
                ]),
                el('div', { className: 'inline-drawer-content anima-settings-body' }, [
                    makeField('ComfyUI Target URL (Mock hoặc Colab)', urlInput),
                    el('div', { className: 'anima-settings-actions' }, [saveBtn, testBtn]),
                    statusEl,
                    makeField('Active Checkpoint', ckptSelect),
                    makeField('Default Negative Prompt', negInput),
                    makeCheckboxRow('Ẩn toàn bộ ảnh Anima trong khung chat', globalHideCheckbox),
                    el('hr', { className: 'anima-divider' }),
                    charHost,
                ]),
            ]),
        ]));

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
            // Bỏ qua nếu server chưa sẵn sàng
        }
    }

    function init() {
        const ctx = getCtx();
        if (!ctx) {
            setTimeout(init, 250);
            return;
        }
        if (initialized) return;
        initialized = true;

        mountSettingsPanel();
        scheduleDecorate();

        document.addEventListener('click', (e) => {
            const btn = e.target?.closest?.('.anima-trigger-btn');
            if (!btn) return;
            e.preventDefault();
            e.stopPropagation();

            const mesEl = btn.closest('.mes');
            const mesId = Number(mesEl?.getAttribute('mesid'));
            if (!mesEl || !Number.isInteger(mesId) || mesId < 0) {
                alert('[Anima Image] Không đọc được mesid của tin nhắn.');
                return;
            }
            openPreviewModal(mesId, mesEl);
        });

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