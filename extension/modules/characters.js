import { MAX_REF_BYTES, PLUGIN_BASE } from "./constants.js";
import {
  apiFetch,
  extractCardDefinition,
  fileToDataUrl,
  getActiveCardAvatar,
  getAuthHeaders,
  getSettings,
  getStCardByAvatar,
  getStCharacters,
  isSafeRefUrl,
  saveSettings,
  slugify,
} from "./context.js";
import {
  el,
  makeCheckboxRow,
  makeField,
  showConfirmDialog,
  showToast,
} from "./dom.js";
import { getEditingState, setEditingState } from "./state.js";

export async function deleteRefFileOnServer(filename) {
  if (!isSafeRefUrl(filename)) return;
  await fetch(`${PLUGIN_BASE}/refs/${encodeURIComponent(filename)}`, {
    method: "DELETE",
    headers: getAuthHeaders(false),
  }).catch(() => {});
}

export function renderCharacterRegistry(host, onUpdate = null, opts = {}) {
  host.textContent = "";
  const settings = getSettings();
  const list = settings.characters;
  const statusEl = el("div", { className: "anima-status", text: "" });
  onUpdate?.(list);

  host.appendChild(
    el("div", { className: "anima-section-header" }, [
      el("strong", { text: `Danh sách (${list.length})` }),
      el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "+ Thêm nhân vật",
        onClick: () => {
          setEditingState({
            isNew: true,
            originalId: null,
            uploadedInSession: [],
            draft: {
              id: "",
              name: "",
              st_avatar: "",
              aliases: [],
              identity_tags: "",
              character_definition: "",
              style_tags: "",
              refs: [],
            },
          });
          renderCharacterRegistry(host, onUpdate, { scrollToEditor: true });
        },
      }),
    ]),
  );

  if (list.length === 0) {
    host.appendChild(
      el("div", {
        className: "anima-muted",
        text: 'Chưa có nhân vật nào. Bấm "+ Thêm nhân vật" để nhập.',
      }),
    );
  } else {
    const listEl = el("div", { className: "anima-char-list" });
    for (const ch of list) {
      const refCount = Array.isArray(ch.refs) ? ch.refs.length : 0;
      const firstValidRef = (ch.refs || []).find((r) =>
        isSafeRefUrl(r?.filename),
      );
      const linkedCard = ch.st_avatar ? getStCardByAvatar(ch.st_avatar) : null;
      const linkLabel = ch.st_avatar
        ? linkedCard
          ? `card: ${linkedCard.name}`
          : "card: không tồn tại"
        : "chưa gắn card";

      const avatarNode = firstValidRef
        ? el("img", {
            className: "anima-char-avatar",
            src: `${PLUGIN_BASE}/refs/${encodeURIComponent(firstValidRef.filename)}`,
            alt: ch.name || ch.id,
            loading: "lazy",
          })
        : el("span", {
            className: "anima-char-avatar is-fallback",
            text: String(ch.name || ch.id || "?").trim().slice(0, 1).toUpperCase(),
            "aria-hidden": "true",
          });
      if (avatarNode.tagName === "IMG") {
        avatarNode.addEventListener("error", () => {
          avatarNode.classList.add("is-broken");
        });
      }

      listEl.appendChild(
        el("div", { className: "anima-char-row" }, [
          el("div", { className: "anima-char-lead" }, [
            avatarNode,
            el("div", { className: "anima-char-info" }, [
              el("span", {
                className: "anima-char-name",
                text: ch.name || ch.id,
              }),
              el("span", {
                className: "anima-char-sub",
                text: `${ch.id} · ${refCount} ref · ${linkLabel}`,
              }),
            ]),
          ]),
          el("div", { className: "anima-bar-actions" }, [
            el("button", {
              type: "button",
              className: "anima-mini-btn",
              text: "Sửa",
              onClick: () => {
                setEditingState({
                  isNew: false,
                  originalId: ch.id,
                  uploadedInSession: [],
                  draft: {
                    ...ch,
                    st_avatar: ch.st_avatar || "",
                    aliases: Array.isArray(ch.aliases) ? [...ch.aliases] : [],
                    refs: Array.isArray(ch.refs)
                      ? ch.refs.map((r) => ({ ...r }))
                      : [],
                  },
                });
                renderCharacterRegistry(host, onUpdate, { scrollToEditor: true });
              },
            }),
            el("button", {
              type: "button",
              className: "anima-mini-btn anima-danger",
              text: "Xóa",
              onClick: async () => {
                const ok = await showConfirmDialog({
                  title: "Xóa nhân vật?",
                  message: `Xóa nhân vật "${ch.name || ch.id}" và toàn bộ ảnh ref đi kèm?`,
                  confirmText: "Xóa nhân vật",
                  danger: true,
                });
                if (!ok) return;
                for (const r of ch.refs || []) {
                  await deleteRefFileOnServer(r.filename);
                }
                settings.characters = settings.characters.filter(
                  (x) => x.id !== ch.id,
                );
                if (getEditingState()?.originalId === ch.id) {
                  setEditingState(null);
                }
                saveSettings();
                renderCharacterRegistry(host, onUpdate);
                showToast(`Đã xóa nhân vật "${ch.name}".`, "ok");
              },
            }),
          ]),
        ]),
      );
    }
    host.appendChild(listEl);
  }

  const editingState = getEditingState();
  if (!editingState) return;
  if (!Array.isArray(editingState.uploadedInSession)) {
    editingState.uploadedInSession = [];
  }

  const d = editingState.draft;
  const nameInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "vd: Natsumi Hasegawa",
    value: d.name,
  });
  const idInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "tự tạo từ tên nếu để trống",
    value: d.id,
  });
  const aliasesInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "Natsumi, Nat (phân cách bởi dấu phẩy)",
    value: (d.aliases || []).join(", "),
  });
  const identityArea = el("textarea", {
    className: "text_pole",
    rows: "2",
    placeholder: "Chỉ đặc điểm cơ thể/tóc/mắt/tai bất biến (KHÔNG trang phục)",
  });
  identityArea.value = d.identity_tags || "";
  const defArea = el("textarea", {
    className: "text_pole",
    rows: "3",
    placeholder: 'Paste định nghĩa nhân vật từ thẻ hoặc bấm "Nạp từ Card"',
  });
  defArea.value = d.character_definition || "";
  const styleArea = el("textarea", {
    className: "text_pole",
    rows: "2",
    placeholder: "vd: (@dishwasher1910:1.4), (@momoko \\(momopoco\\):1.4)",
  });
  styleArea.value = d.style_tags || "";

  const activeAvatar = getActiveCardAvatar();
  const cardSelect = el("select", { className: "text_pole" }, [
    el("option", {
      value: "",
      text: "(Không liên kết card — NPC / thủ công)",
      selected: !d.st_avatar,
    }),
    ...getStCharacters().map((c) =>
      el("option", {
        value: c.avatar,
        text: `${c.name} (${c.avatar})${c.avatar === activeAvatar ? " [đang mở]" : ""}`,
        selected: d.st_avatar === c.avatar,
      }),
    ),
  ]);

  const pullFromCard = (overwrite = false) => {
    const card = getStCardByAvatar(cardSelect.value);
    if (!card) return;
    if (overwrite || !nameInput.value.trim()) nameInput.value = card.name || "";
    if (overwrite || !idInput.value.trim())
      idInput.value = slugify(card.name || "");
    const defText = extractCardDefinition(card);
    if (defText && (overwrite || !defArea.value.trim()))
      defArea.value = defText;
  };

  cardSelect.addEventListener("change", () => {
    d.st_avatar = cardSelect.value;
    if (cardSelect.value) pullFromCard(false);
  });

  const pullCardBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Nạp từ Card",
    onClick: () => {
      if (!cardSelect.value) {
        statusEl.className = "anima-status is-err";
        statusEl.textContent = "Hãy chọn 1 ST Card trước.";
        return;
      }
      pullFromCard(true);
      statusEl.className = "anima-status is-ok";
      statusEl.textContent =
        'Đã nạp mô tả từ ST Card (bấm "Lưu nhân vật" để lưu).';
    },
  });

  const syncDraftText = () => {
    d.st_avatar = cardSelect.value || "";
    d.name = nameInput.value.trim();
    d.id = slugify(idInput.value.trim());
    d.aliases = aliasesInput.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    d.identity_tags = identityArea.value.trim();
    d.character_definition = defArea.value.trim();
    d.style_tags = styleArea.value.trim();
  };

  const refsContainer = el("div", { className: "anima-ref-list" });
  const renderRefs = () => {
    refsContainer.textContent = "";
    for (const ref of d.refs) {
      if (!isSafeRefUrl(ref.filename)) continue;
      const thumb = el("img", {
        src: `${PLUGIN_BASE}/refs/${encodeURIComponent(ref.filename)}`,
        alt: ref.ref_id,
        className: "anima-ref-thumb",
      });
      thumb.addEventListener("error", () => {
        thumb.classList.add("is-broken");
        thumb.title = "Không tìm thấy file ref trên server";
      });
      const noteInput = el("input", {
        type: "text",
        className: "text_pole",
        placeholder: "wearing_note: mô tả ngắn trang phục trong ảnh ref",
        "aria-label": "wearing_note",
        value: ref.wearing_note || "",
        onInput: (e) => {
          ref.wearing_note = e.target.value;
        },
      });
      const styleChk = el("input", {
        type: "checkbox",
        checked: Boolean(ref.has_target_style),
        onChange: (e) => {
          ref.has_target_style = e.target.checked;
        },
      });
      refsContainer.appendChild(
        el("div", { className: "anima-ref-card" }, [
          thumb,
          el("div", { className: "anima-ref-fields" }, [
            el("div", { className: "anima-ref-head" }, [
              el("span", { className: "anima-char-sub", text: ref.ref_id }),
              el("button", {
                type: "button",
                className: "anima-mini-btn anima-danger",
                text: "Xóa",
                onClick: async () => {
                  const ok = await showConfirmDialog({
                    title: "Xóa ảnh Ref?",
                    message: `Xóa ảnh ref "${ref.ref_id}" khỏi nhân vật và ổ cứng?`,
                    confirmText: "Xóa Ref",
                    danger: true,
                  });
                  if (!ok) return;
                  await deleteRefFileOnServer(ref.filename);
                  d.refs = d.refs.filter((r) => r.filename !== ref.filename);
                  editingState.uploadedInSession =
                    editingState.uploadedInSession.filter(
                      (fn) => fn !== ref.filename,
                    );
                  if (!editingState.isNew) {
                    const existing = settings.characters.find(
                      (c) => c.id === editingState.originalId,
                    );
                    if (existing) {
                      existing.refs = existing.refs.filter(
                        (r) => r.filename !== ref.filename,
                      );
                      saveSettings();
                    }
                  }
                  renderRefs();
                },
              }),
            ]),
            noteInput,
            makeCheckboxRow("Có sẵn target style", styleChk),
          ]),
        ]),
      );
    }
  };
  renderRefs();

  const fileInput = el("input", {
    type: "file",
    accept: "image/png,image/jpeg,image/webp",
    multiple: true,
    onChange: async () => {
      syncDraftText();
      const files = Array.from(fileInput.files || []);
      fileInput.value = "";
      for (const file of files) {
        if (file.size > MAX_REF_BYTES) {
          statusEl.className = "anima-status is-err";
          statusEl.textContent = `${file.name} vượt quá 10 MB.`;
          continue;
        }
        statusEl.className = "anima-status";
        statusEl.textContent = `Đang tải lên ${file.name}...`;
        try {
          const dataUrl = await fileToDataUrl(file);
          const prefix = slugify(d.id || d.name || "ref") || "ref";
          const data = await apiFetch("/refs/upload", {
            method: "POST",
            json: { prefix, data_url: dataUrl },
          });
          d.refs.push({
            ref_id: data.ref_id,
            filename: data.filename,
            wearing_note: "",
            has_target_style: true,
          });
          editingState.uploadedInSession.push(data.filename);
          renderRefs();
          statusEl.className = "anima-status is-ok";
          statusEl.textContent = `Đã upload ref: ${data.filename}`;
        } catch (err) {
          statusEl.className = "anima-status is-err";
          statusEl.textContent = `Upload thất bại: ${err.message}`;
        }
      }
    },
  });

  const editorEl = el("div", { className: "anima-char-editor" }, [
    el("strong", {
      text: editingState.isNew
        ? "Thêm nhân vật mới"
        : `Chỉnh sửa: ${editingState.originalId}`,
    }),
    el("div", { className: "anima-card-bind-row" }, [
      makeField("Liên kết ST Card (tùy chọn)", cardSelect),
      pullCardBtn,
    ]),
    makeField("Tên nhân vật", nameInput),
    makeField("Slug ID", idInput),
    makeField("Aliases (phân cách dấu phẩy)", aliasesInput),
    makeField("Identity tags (bất biến, KHÔNG đồ)", identityArea),
    makeField("Character definition", defArea),
    makeField("Style tags (tùy chọn)", styleArea),
    makeField("Upload ảnh Ref (PNG/JPG/WebP ≤ 10MB)", fileInput),
    refsContainer,
    statusEl,
    el("div", { className: "anima-settings-actions" }, [
      el("button", {
        type: "button",
        className: "menu_button anima-primary",
        text: "Lưu nhân vật",
        onClick: () => {
          syncDraftText();
          if (!d.name) {
            statusEl.className = "anima-status is-err";
            statusEl.textContent = "Cần nhập tên nhân vật.";
            return;
          }
          if (!d.id) d.id = slugify(d.name);
          if (!d.id) {
            statusEl.className = "anima-status is-err";
            statusEl.textContent = "Slug ID không hợp lệ.";
            return;
          }
          const conflict = settings.characters.find(
            (c) => c.id === d.id && c.id !== editingState.originalId,
          );
          if (conflict) {
            statusEl.className = "anima-status is-err";
            statusEl.textContent = `ID "${d.id}" đã tồn tại.`;
            return;
          }
          const record = { ...d };
          if (editingState.isNew) {
            settings.characters.push(record);
          } else {
            const idx = settings.characters.findIndex(
              (c) => c.id === editingState.originalId,
            );
            if (idx >= 0) settings.characters[idx] = record;
            else settings.characters.push(record);
          }
          saveSettings();
          setEditingState(null);
          renderCharacterRegistry(host, onUpdate);
          showToast(`Đã lưu nhân vật "${record.name}".`, "ok");
        },
      }),
      el("button", {
        type: "button",
        className: "menu_button",
        text: "Đóng",
        onClick: async () => {
          const orphanRefs = Array.isArray(editingState.uploadedInSession)
            ? [...editingState.uploadedInSession]
            : [];
          if (orphanRefs.length > 0) {
            for (const fn of orphanRefs) {
              await deleteRefFileOnServer(fn);
            }
          }
          setEditingState(null);
          renderCharacterRegistry(host, onUpdate);
        },
      }),
    ]),
  ]);

  host.appendChild(editorEl);
  if (opts?.scrollToEditor) {
    requestAnimationFrame(() => {
      editorEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }
}
