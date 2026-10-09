/** The profile parents see while a number belongs to a teacher. */
export function teacherProfile(teacher: { firstName: string; lastName: string }) {
  return { firstName: teacher.firstName, lastName: teacher.lastName, bio: "Teacher at CIRQLE Academy" };
}

/** A free number shows the school, so a former teacher's parents never see a stranger's name. */
export const freeNumberProfile = { firstName: "CIRQLE Academy", lastName: "", bio: "" };

/** How a free number is named in Element's sidebar ("Telegram · Свободный номер +447877300139"). */
export function freeNumberDisplayName(phone: string): string {
  return `Свободный номер ${phone}`;
}

const cyrillicLetters: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l",
  м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh",
  щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** "Анна-Мария" → "anna_maria", "José" → "jose". */
function usernamePart(name: string): string {
  return name
    .toLowerCase()
    .replace(/[а-яё]/g, letter => cyrillicLetters[letter] ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Telegram usernames: 5–32 characters, a–z, 0–9 and "_", starting with a letter and not ending with "_". */
const usernamePattern = /^[a-z][a-z0-9_]{3,30}[a-z0-9]$/;

/**
 * Usernames to try in order: `anna_cirqle`, then `anna_ivanova_cirqle`, then
 * `anna_ivanova_cirqle2` … `9`. Parents find the teacher by it, since the number is hidden.
 */
export function teacherUsernameCandidates(teacher: { firstName: string; lastName: string }): string[] {
  const first = usernamePart(teacher.firstName) || "teacher";
  const full = [first, usernamePart(teacher.lastName)].filter(Boolean).join("_").slice(0, 24).replace(/_+$/, "");
  const candidates = [`${first.slice(0, 25).replace(/_+$/, "")}_cirqle`, `${full}_cirqle`];
  for (let suffix = 2; suffix <= 9; suffix++) candidates.push(`${full}_cirqle${suffix}`);
  return [...new Set(candidates)].filter(username => usernamePattern.test(username));
}
