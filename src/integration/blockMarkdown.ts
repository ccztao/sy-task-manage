/** 文档列表项复选框解析：区分「是任务列表项」和「已勾选」，不要混用 */
export function isMarkdownTaskItem(markdown: string): boolean {
    return /^\s*-\s*(?:\{:[^}]*\}\s*)?\[[ xX]\]/.test(markdown || "");
}

export function isMarkdownTaskChecked(markdown: string): boolean {
    const match = /^\s*-\s*(?:\{:[^}]*\}\s*)?\[([ xX])\]/.exec(markdown || "");
    return !!match && match[1].toLowerCase() === "x";
}

export function setMarkdownTaskChecked(kramdown: string, checked: boolean): string {
    return (kramdown || "").replace(/^(\s*-\s*(?:\{:[^}]*\}\s*)?)\[[ xX]\]/, `$1[${checked ? "x" : " "}]`);
}
