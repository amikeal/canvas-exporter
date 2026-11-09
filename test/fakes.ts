import type { CanvasApi, CanvasCourse, ContentExport, GradebookData, Teacher } from '../src/canvas.js';
import { emptyZip, streamOf } from './helpers.js';

export const course = { id: 9, name: 'Digital Ethics', code: 'ETH 101', term: 'Fall 2026' };

export class FakeCanvas implements CanvasApi {
  courses: CanvasCourse[] = [];
  teachers: Teacher[] = [{ userId: 1, name: 'Ada Lovelace', loginId: 'ada', sectionLimited: false }];
  exportState: ContentExport['workflow_state'] = 'exporting';
  payload: Uint8Array = emptyZip(1000);
  downloads = 0;
  async *listCourses() {
    yield* this.courses;
  }
  async getCourse(id: number) {
    return { id, name: course.name, course_code: course.code };
  }
  async startExport(): Promise<ContentExport> {
    return { id: 77, workflow_state: 'created' };
  }
  async getExport(_c: number, id: number): Promise<ContentExport> {
    return {
      id,
      workflow_state: this.exportState,
      created_at: '2026-11-08T06:30:00Z',
      attachment: this.exportState === 'exported' ? { url: 'https://canvas.example.edu/files/1/download', size: this.payload.length } : undefined,
    };
  }
  async listTeachers() {
    return this.teachers;
  }
  async openDownload() {
    this.downloads++;
    return { body: streamOf(this.payload), size: this.payload.length };
  }
  gradebook: GradebookData = {
    assignments: [{ id: 10, name: 'Essay', pointsPossible: 10 }],
    students: [{ userId: 50, sortableName: 'Student, Sam', loginId: 'sam', sections: ['Section 1'], grades: { current_score: 90 } }],
    submissions: [{ assignmentId: 10, userId: 50, score: 9 }],
  };
  gradebookCalls = 0;
  async getGradebook() {
    this.gradebookCalls++;
    return this.gradebook;
  }
}
