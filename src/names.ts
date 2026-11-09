// Human-readable names for drives, folders and files.

import type { CanvasCourse } from './canvas.js';

/** Collapse whitespace/control chars and cap length; never empty. */
export function cleanName(s: string, max = 120): string {
  const t = s
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return t || '_';
}

export interface CourseRef {
  id: number;
  name: string;
  code: string;
  term?: string;
}

export function courseRef(c: CanvasCourse): CourseRef {
  return { id: c.id, name: c.name, code: c.course_code, term: c.term?.name };
}

/** Folder path inside an instructor's drive: [term, "CODE – Name"]. */
export function courseFolderPath(c: CourseRef): string[] {
  const title = c.code && c.name && !c.name.startsWith(c.code) ? `${c.code} – ${c.name}` : c.name || c.code || `Course ${c.id}`;
  return [cleanName(c.term || 'No term'), cleanName(`${title} (${c.id})`)];
}

/** "2026-11-08 export 4711.imscc" — sorts chronologically within the course folder. */
export function exportFileName(exportId: number, at: Date): string {
  return `${at.toISOString().slice(0, 10)} export ${exportId}.imscc`;
}

/** "2026-11-08 grades 4711.csv" — sits next to the export it was taken with. */
export function gradesFileName(exportId: number, at: Date): string {
  return `${at.toISOString().slice(0, 10)} grades ${exportId}.csv`;
}

export function driveName(prefix: string, teacherName: string, email: string): string {
  // The address local part keeps names unique when two instructors share a display name.
  return cleanName(`${prefix} – ${teacherName} (${email.split('@')[0]})`, 100);
}
