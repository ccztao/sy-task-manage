import { h } from "./dom";

let activePopup: HTMLElement | null = null;
let activeCleanup: (() => void) | null = null;
const enhanced = new WeakMap<HTMLSelectElement, { trigger: HTMLButtonElement; sync: () => void }>();

function closePopup(): void {
    activePopup?.remove();
    activePopup = null;
    activeCleanup?.();
    activeCleanup = null;
}

function isPluginSelect(select: HTMLSelectElement): boolean {
    return !!select.closest(".stm-dialog, .stm-quickbar, .stm-panel, .stm-project-popup, .stm-setting-select");
}

function makeOption(select: HTMLSelectElement, option: HTMLOptionElement, current: string): HTMLElement {
    const selected = option.value === current;
    const row = h("button", {
        class: `stm-select-popup-item${selected ? " is-active" : ""}${option.disabled ? " is-disabled" : ""}`,
        attrs: { type: "button", disabled: option.disabled },
    }, [
        h("span", { class: "stm-select-popup-check", text: selected ? "✓" : "" }),
        h("span", { class: "stm-select-popup-label", text: option.textContent || "" }),
    ]);
    if (!option.disabled) {
        row.addEventListener("click", () => {
            select.value = option.value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
            closePopup();
        });
    }
    return row;
}

function openPopup(select: HTMLSelectElement, anchor: HTMLElement): void {
    closePopup();
    if (select.disabled || !select.options.length) return;
    const popup = h("div", { class: "stm-select-popup" });
    const current = select.value;
    for (const child of Array.from(select.children)) {
        if (child instanceof HTMLOptGroupElement) {
            popup.append(h("div", { class: "stm-select-popup-group", text: child.label }));
            for (const option of Array.from(child.children) as HTMLOptionElement[]) {
                if (option.hidden) continue;
                popup.append(makeOption(select, option, current));
            }
        } else if (child instanceof HTMLOptionElement && !child.hidden) {
            popup.append(makeOption(select, child, current));
        }
    }
    if (!popup.childElementCount) return;
    document.body.append(popup);
    activePopup = popup;
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(180, rect.width);
    let left = rect.left;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    let top = rect.bottom + 4;
    if (top + popup.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - popup.offsetHeight - 4);
    popup.style.left = `${Math.max(8, left)}px`;
    popup.style.top = `${top}px`;
    popup.style.width = `${width}px`;

    const onDown = (ev: MouseEvent) => {
        if (!popup.contains(ev.target as Node) && ev.target !== select) closePopup();
    };
    const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") closePopup();
    };
    const onScroll = (ev: Event) => {
        if (ev.target instanceof Node && popup.contains(ev.target)) return;
        closePopup();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    activeCleanup = () => {
        document.removeEventListener("mousedown", onDown, true);
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("scroll", onScroll, true);
    };
}

/** 把插件里的原生 select 替换成和项目选择器一致的可视触发器 */
function enhance(select: HTMLSelectElement): void {
    if (enhanced.has(select) || !isPluginSelect(select)) return;
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "b3-select stm-select-trigger";
    trigger.innerHTML = '<span class="stm-select-trigger-label"></span><span class="stm-select-trigger-chevron">⌄</span>';
    select.classList.add("stm-select-native");
    select.after(trigger);
    const label = trigger.querySelector<HTMLElement>(".stm-select-trigger-label")!;
    const sync = () => {
        label.textContent = select.selectedOptions[0]?.textContent || "";
        trigger.disabled = select.disabled;
    };
    select.addEventListener("change", sync);
    trigger.addEventListener("click", ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openPopup(select, trigger);
    });
    trigger.addEventListener("keydown", ev => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        openPopup(select, trigger);
    });
    sync();
    enhanced.set(select, { trigger, sync });
}

function scan(root: ParentNode): void {
    if (root instanceof HTMLSelectElement) enhance(root);
    for (const select of Array.from(root.querySelectorAll<HTMLSelectElement>("select.b3-select"))) enhance(select);
}

/** 将插件内的原生下拉统一成项目选择器风格的自定义浮层 */
export function installSelectPopover(): () => void {
    scan(document);
    const observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
                if (node instanceof HTMLElement) scan(node);
            }
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // 兜底：尚未完成增强的 select 被点击时也打开自定义浮层
    const onMouseDown = (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        const select = target.closest<HTMLSelectElement>("select.b3-select");
        if (!select || !isPluginSelect(select) || enhanced.has(select)) return;
        ev.preventDefault();
        ev.stopPropagation();
        openPopup(select, select);
    };
    document.addEventListener("mousedown", onMouseDown, true);

    return () => {
        observer.disconnect();
        document.removeEventListener("mousedown", onMouseDown, true);
        closePopup();
    };
}
