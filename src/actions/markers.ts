'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireInstructor } from '@/lib/auth';
import { parseForm, type ActionState } from '@/lib/validation';
import { parseMarkerTime } from '@/lib/markers';
import { fail, ok } from './helpers';

const markerSchema = z.object({
  kind: z.enum(['chapter', 'moment']),
  title: z.string().trim().min(1).max(120),
  time: z.string().trim().min(1).max(10),
});

/** Adds a chapter or moment to a lesson video. RLS (can_manage_course) decides who may write. */
export async function addMarkerAction(courseId: string, lessonId: string, _: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase } = await requireInstructor();
  const parsed = parseForm(markerSchema, formData);
  if (!parsed.ok) return fail('err.invalid_input');
  const seconds = parseMarkerTime(parsed.data.time);
  if (seconds === null || seconds > 86400) return fail('markers.err_time');
  const { error } = await supabase.from('lesson_markers').insert({ lesson_id: lessonId, kind: parsed.data.kind, title: parsed.data.title, start_seconds: seconds });
  if (error) return fail(error.code === '23505' ? 'markers.err_dup' : 'err.forbidden');
  revalidatePath(`/instructor/courses/${courseId}/lessons/${lessonId}`);
  return ok('msg.saved');
}

export async function deleteMarkerAction(courseId: string, lessonId: string, markerId: string): Promise<void> {
  const { supabase } = await requireInstructor();
  if (!z.string().uuid().safeParse(markerId).success) return;
  await supabase.from('lesson_markers').delete().eq('id', markerId).eq('lesson_id', lessonId);
  revalidatePath(`/instructor/courses/${courseId}/lessons/${lessonId}`);
}
