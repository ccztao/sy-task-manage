/** 把思源块引用 Markdown 转成可读的标题文字，避免任务标题出现 block id */
export function displayTitleFromMarkup(text: string): string {
    return String(text || "")
        .replace(/\(\(\s*[A-Za-z0-9_-]+\s+["']([^"']*)["']\s*\)\)/g, "$1")
        .replace(/\(\(\s*[A-Za-z0-9_-]+\s*\)\)/g, "")
        .replace(/\[([^\]]*)\]\(siyuan:\/\/[^)]+\)/g, "$1")
        .trim();
}
