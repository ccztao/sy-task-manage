/** 事项管理 - 核心数据类型 */

export type TaskStatus = "todo" | "doing" | "done" | "abandoned";
export type Priority = "none" | "low" | "medium" | "high";
export type RepeatFreq = "daily" | "weekly" | "monthly" | "yearly";

export interface RepeatRule {
    freq: RepeatFreq;
    interval: number;
    /** 截止日期 YYYY-MM-DD */
    until: string | null;
    /** 总共重复次数（包含首次） */
    count: number | null;
}

export interface TaskInstance {
    completedAt?: number;
    skipped?: boolean;
    /** 仅针对这一次 occurrence 的覆盖字段 */
    title?: string;
    note?: string;
    startTime?: string | null;
    endTime?: string | null;
}

export interface Task {
    id: string;
    title: string;
    note: string;
    projectId: string | null;
    status: TaskStatus;
    priority: Priority;
    /** 在事项列表中置顶显示 */
    pinned: boolean;
    /** 开始/提醒日期 YYYY-MM-DD */
    startDate: string | null;
    /** 开始/提醒时间 HH:mm */
    startTime: string | null;
    endDate: string | null;
    endTime: string | null;
    /** 提前提醒分钟数；0 表示准时 */
    reminderOffset: number;
    /** 绑定的思源块或文档 ID */
    blockId: string | null;
    docId: string | null;
    parentId: string | null;
    /** 子任务列表块 ID（父事项使用） */
    subtaskListId?: string | null;
    sort: number;
    repeat: RepeatRule | null;
    /** 非重复事项的完成时间 */
    completedAt: number | null;
    /** 完成的番茄钟专注次数 */
    pomodoroCount: number;
    /** 累计番茄钟专注分钟数 */
    pomodoroMinutes: number;
    /** 每日番茄次数：YYYY-MM-DD -> count */
    pomodoroHistory: Record<string, number>;
    /** 重复事项按“ occurrences 日期 ”记录完成状态和单次覆盖 */
    instances: Record<string, TaskInstance>;
    /** 被单独移动到其他日期的 occurrence 日期 */
    extraOccurrences?: string[];
    /** GTD「某天」：暂时不安排，不出现在随时列表 */
    someday: boolean;
    /** 没有日期但明确想放进「随时」列表 */
    anytime: boolean;
    /** 已发送提醒记录：key -> 时间戳 */
    notified: Record<string, number>;
    createdAt: number;
    updatedAt: number;
}

export type CheckinFrequency = "daily" | "weekly" | "monthly";

export interface CheckinEvent {
    at: number;
    /** 1–5，对应非常不愉快到非常愉快 */
    mood?: number | null;
}

export interface CheckinRecord {
    at: number;
    count: number;
    target: number;
    success: boolean;
    /** 当天最近一次心情，兼容旧数据 */
    mood?: number | null;
    events?: CheckinEvent[];
    logBlockId?: string | null;
}

export interface Checkin {
    id: string;
    title: string;
    note: string;
    color: string;
    blockId: string | null;
    docId: string | null;
    target: number;
    /** 目标单位，如 个、公里、分钟、页 */
    unit: string;
    frequency: CheckinFrequency;
    interval: number;
    startDate: string | null;
    endDate: string | null;
    records: Record<string, CheckinRecord>;
    archived: boolean;
    sort: number;
    createdAt: number;
    updatedAt: number;
}

export interface CategoryMeta {
    name: string;
    color: string;
    emoji: string;
    sort: number;
}

export type ProjectManualStatus = "auto" | "active" | "paused" | "done";

export interface Project {
    id: string;
    name: string;
    color: string;
    note: string;
    /** 项目分类，空字符串表示未分类 */
    category: string;
    /** 手动状态；auto 按开始/结束日期自动判断 */
    status: ProjectManualStatus;
    /** 项目图标（emoji），空字符串使用默认图标 */
    emoji: string;
    /** 关联的文档 ID，用于在该文档下创建事项时自动归入本项目 */
    docId: string | null;
    startDate: string | null;
    endDate: string | null;
    archived: boolean;
    sort: number;
    createdAt: number;
    updatedAt: number;
}

export type AutoTaskHeadingLevel = "off" | "h5" | "h6" | "both";

export type CustomFilterDate = "any" | "today" | "upcoming" | "overdue" | "nodate";

/** 保存下来的组合筛选；字段之间 AND，同一字段内多个值是 OR */
export interface CustomFilter {
    id: string;
    name: string;
    /** 项目分类：项目所属分类匹配任一即可 */
    categories: string[];
    projectIds: string[];
    priorities: Priority[];
    /** 未选择时默认只显示待办和进行中 */
    statuses: TaskStatus[];
    date: CustomFilterDate;
}

export interface Settings {
    version: number;
    dockEnabled: boolean;
    checkinEnabled: boolean;
    notifications: boolean;
    defaultReminderTime: string;
    dayStartTime: string;
    showCompleted: boolean;
    dateHeadingLevel: number;
    autoTaskFromList: boolean;
    autoTaskHeadingLevel: AutoTaskHeadingLevel;
    /** 添加子任务时父任务块的标题级别：auto 保持原样 */
    subtaskParentHeading: "auto" | "list" | "h5" | "h6";
    /** 是否读取 Mankeep 生日与纪念日 */
    mankeepEnabled: boolean;
    mankeepCalendar: boolean;
    mankeepKanban: boolean;
    mankeepTable: boolean;
    mankeepGantt: boolean;
    calendarColorMode: "muted" | "vivid";
    privacyMode: boolean;
    weekStart: 0 | 1;
    confirmDelete: boolean;
    /** 项目分类的展示信息与排序；项目仍通过分类名关联 */
    categories: CategoryMeta[];
    /** 用户保存的自定义筛选 */
    customFilters: CustomFilter[];
}

export const DEFAULT_SETTINGS: Settings = {
    version: 1,
    dockEnabled: true,
    checkinEnabled: true,
    notifications: true,
    defaultReminderTime: "08:00",
    dayStartTime: "03:00",
    showCompleted: true,
    dateHeadingLevel: 3,
    autoTaskFromList: true,
    autoTaskHeadingLevel: "off",
    subtaskParentHeading: "list",
    mankeepEnabled: true,
    mankeepCalendar: true,
    mankeepKanban: false,
    mankeepTable: false,
    mankeepGantt: false,
    calendarColorMode: "muted",
    privacyMode: false,
    weekStart: 1,
    confirmDelete: true,
    categories: [],
    customFilters: [],
};

export interface TaskItem {
    task: Task;
    /** 本次 occurrence 的日期；无日期事项为 null */
    date: string | null;
    key: string;
    done: boolean;
    overdue: boolean;
    isRepeat: boolean;
}

export const PRIORITY_WEIGHT: Record<Priority, number> = {
    none: 0,
    low: 1,
    medium: 2,
    high: 3,
};

export const PRIORITY_COLORS: Record<Priority, string> = {
    none: "var(--b3-border-color)",
    low: "var(--b3-theme-primary-lightest)",
    medium: "var(--b3-theme-secondary)",
    high: "var(--b3-theme-error)",
};
