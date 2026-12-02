export interface MoodOption {
    value: number;
    emoji: string;
    label: string;
    color: string;
}

/** 参考 Apple「心理状态」的五档情绪 */
export const MOODS: MoodOption[] = [
    { value: 1, emoji: "😣", label: "非常不愉快", color: "#d9534f" },
    { value: 2, emoji: "🙁", label: "不愉快", color: "#e08a45" },
    { value: 3, emoji: "😐", label: "一般", color: "#9a9a9a" },
    { value: 4, emoji: "🙂", label: "愉快", color: "#4cae8b" },
    { value: 5, emoji: "😄", label: "非常愉快", color: "#20b084" },
];

export function moodOf(value?: number | null): MoodOption | null {
    return MOODS.find(m => m.value === value) || null;
}
