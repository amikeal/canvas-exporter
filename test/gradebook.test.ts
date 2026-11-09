import { describe, expect, it } from 'vitest';
import type { GradebookData, GradebookStudent } from '../src/canvas.js';
import { buildGradebookCsv, csvCell } from '../src/gradebook.js';

const student = (s: Partial<GradebookStudent> & { userId: number }): GradebookStudent => ({
  sortableName: `Student ${s.userId}`,
  sections: ['Section 1'],
  grades: {},
  ...s,
});

const decode = (b: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b);

describe('csvCell', () => {
  it.each([
    ['plain', 'plain'],
    ['a,b', '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ['two\nlines', '"two\nlines"'],
    ['=HYPERLINK("http://x","y")', `"'=HYPERLINK(""http://x"",""y"")"`],
    ['+1', "'+1"],
    ['-2', "'-2"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['  =1+1', "'  =1+1"],
    ['\tcmd', "'\tcmd"],
    ['A-', 'A-'],
  ])('%j -> %s', (input, out) => expect(csvCell(input)).toBe(out));

  it('writes numbers as numbers (no formula escaping), rounded to 2 places', () => {
    expect(csvCell(-1)).toBe('-1');
    expect(csvCell(87.456)).toBe('87.46');
    expect(csvCell(null)).toBe('');
    expect(csvCell(Number.NaN)).toBe('');
  });
});

describe('buildGradebookCsv', () => {
  const data: GradebookData = {
    assignments: [
      { id: 10, name: 'Essay, part 1', pointsPossible: 10 },
      { id: 11, name: 'Lab', pointsPossible: 5 },
      { id: 12, name: 'GPA', pointsPossible: 4, gradingType: 'gpa_scale' },
    ],
    students: [
      student({ userId: 1, sortableName: 'Lovelace, Ada', sisUserId: 'S1', loginId: 'ada', sections: ['A', 'B'], grades: { current_score: 91.5, final_score: 80, current_grade: 'A-', final_grade: 'B' } }),
      student({ userId: 2, sortableName: '=cmd|calc', loginId: 'x' }),
    ],
    submissions: [
      { assignmentId: 10, userId: 1, score: 9.5 },
      { assignmentId: 11, userId: 1, excused: true, score: null },
      { assignmentId: 12, userId: 1, score: 3.7, grade: 'A-' },
      { assignmentId: 10, userId: 2, score: null },
    ],
  };

  it('matches Canvas layout: BOM, header, points row, cells, totals, CRLF', () => {
    const bytes = buildGradebookCsv(data);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = decode(bytes).slice(1).split('\r\n');
    expect(lines.at(-1)).toBe('');
    expect(lines[0]).toBe(
      'Student,ID,SIS User ID,SIS Login ID,Section,"Essay, part 1 (10)",Lab (11),GPA (12),Current Score,Unposted Current Score,Final Score,Unposted Final Score,Current Grade,Unposted Current Grade,Final Grade,Unposted Final Grade',
    );
    expect(lines[1]).toBe('"    Points Possible",,,,,10,5,4,(read only),(read only),(read only),(read only),(read only),(read only),(read only),(read only)');
    expect(lines[2]).toBe('"Lovelace, Ada",1,S1,ada,"A, B",9.5,EX,A-,91.5,,80,,A-,,B,');
    // Not assigned -> N/A; assigned but ungraded -> empty; formula-looking name neutralised.
    expect(lines[3]).toBe("'=cmd|calc,2,,x,Section 1,,N/A,N/A,,,,,,,,");
  });

  it('omits SIS User ID and letter-grade columns when Canvas returned none', () => {
    const header = decode(buildGradebookCsv({ ...data, students: [student({ userId: 3 })] })).slice(1).split('\r\n')[0]!;
    expect(header).toBe('Student,ID,SIS Login ID,Section,"Essay, part 1 (10)",Lab (11),GPA (12),Current Score,Unposted Current Score,Final Score,Unposted Final Score');
  });
});
