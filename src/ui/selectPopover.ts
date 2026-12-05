import { h } from "./dom";

let activePopup: HTMLElement | null = null;
let activeCleanup: (() => void) | null = null;

function closePopup(): void {
    activePopup?.remove();
    activePopup = null;
    activeCleanup?.();
    activeCleanup = null;
}

function isPluginSelect(select: HTMLSelectElement): boolean {
    return !!select.closest(".stm-dialog, .stm-quickbar, .stm-panel, .stm-project-popup, .stm-setting-select");
}

function openPopup(select: HTMLSelectElement): void {
    closePopup();
    if (select.disabled || !select.options.length) return;
    const popup = h("div", { class: "stm-select-popup" });
    const current = select.value;
    for (const child of Array.from(select.children)) {
        if (child instanceof HTMLOptGroupElement) {
            popup.append(h("div", { class: "stm-select-popup-group", text: child.label }));
            for (const option of Array.from(child.children) as HTMLOptionElement[]) {
                if (option.hidden) continue;
                popup.append(makeOption(select, option, current, popup));
            }
        } else if (child instanceof HTMLOptionElement && !child.hidden) {
            popup.append(makeOption(select, child, current, popup));
        }
    }
    if (!popup.childElementCount) return;
    document.body.append(popup);
    activePopup = popup;
    const rect = select.getBoundingClientRect();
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

function makeOption(select: HTMLSelectElement, option: HTMLOptionElement, current: string, popup: HTMLElement): HTMLElement {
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

/** 将插件内的原生下拉统一成项目选择器风格的自定义浮层 */
export function installSelectPopover(): () => void {
    const onMouseDown = (ev: MouseEvent) => {
        const target = ev.target as HTMLElement;
        const select = target.closest<HTMLSelectElement>("select.b3-select");
        if (!select || !isPluginSelect(select)) return;
        ev.preventDefault();
        ev.stopPropagation();
        openPopup(select);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const target = ev.target as HTMLElement;
        const select = target instanceof HTMLSelectElement ? target : null;
        if (!select || !isPluginSelect(select)) return;
        ev.preventDefault();
        ev.stopPropagation();
        openPopup(select);
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
        document.removeEventListener("mousedown", onMouseDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        closePopup();
    };
}
