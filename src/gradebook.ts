// Gradebook CSV in the layout of Canvas's own export (lib/gradebook_exporter.rb):
// student columns, one column per assignment, a "Points Possible" row, then the
// course totals. Assignment-group subtotals are not exposed by the API and are
// left out rather than recomputed.

import type { GradebookData } from './canvas.js';

type Cell = string | number | null | undefined;

const READ_ONLY = '(read only)';
const TOTALS = ['Current Score', 'Unposted Current Score', 'Final Score', 'Unposted Final Score'] as const;
const GRADES = ['Current Grade', 'Unposted Current Grade', 'Final Grade', 'Unposted Final Grade'] as const;

/** Canvas rounds displayed numbers to two places. */
function num(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/**
 * One CSV field. Numbers are written as numbers. Text that a spreadsheet would
 * evaluate (=, +, -, @ after optional whitespace, or a leading tab/CR) gets a
 * leading apostrophe; then RFC 4180 quoting.
 */
export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? num(v) : '';
  let s = v;
  if (/^\s*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** UTF-8 with BOM (so Excel detects the encoding) and CRLF line endings. */
export function buildGradebookCsv(data: GradebookData): Uint8Array {
  const { assignments, students } = data;
  const subs = new Map(data.submissions.map((s) => [`${s.userId}:${s.assignmentId}`, s]));
  const withSis = students.some((s) => s.sisUserId);
  const withGrades = students.some((s) => s.grades.current_grade != null || s.grades.final_grade != null);
  const lead = (cells: Cell[]): Cell[] => (withSis ? cells : cells.filter((_, i) => i !== 2));

  const rows: Cell[][] = [];
  rows.push([
    ...lead(['Student', 'ID', 'SIS User ID', 'SIS Login ID', 'Section']),
    ...assignments.map((a) => `${a.name} (${a.id})`),
    ...TOTALS,
    ...(withGrades ? GRADES : []),
  ]);
  rows.push([
    ...lead(['    Points Possible', null, null, null, null]),
    ...assignments.map((a) => a.pointsPossible),
    ...TOTALS.map(() => READ_ONLY),
    ...(withGrades ? GRADES.map(() => READ_ONLY) : []),
  ]);
  for (const st of students) {
    const g = st.grades;
    rows.push([
      ...lead([st.sortableName, st.userId, st.sisUserId, st.loginId, st.sections.join(', ')]),
      ...assignments.map((a): Cell => {
        const s = subs.get(`${st.userId}:${a.id}`);
        // Canvas creates a submission row for every assigned student; none means not assigned.
        if (!s) return 'N/A';
        if (s.excused) return 'EX';
        if (a.gradingType === 'gpa_scale' && s.score != null) return s.grade;
        return s.score;
      }),
      g.current_score,
      g.unposted_current_score,
      g.final_score,
      g.unposted_final_score,
      ...(withGrades ? [g.current_grade, g.unposted_current_grade, g.final_grade, g.unposted_final_grade] : []),
    ]);
  }
  const text = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return new TextEncoder().encode(text);
}
