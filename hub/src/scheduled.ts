import { randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { ScheduledId, type ScheduledMessage } from '@orfoni/protocol';
import { z } from 'zod';

// The files of a message as the hub saved them, each by its path under uploads.
export const Uploads = z.object({ images: z.array(z.string()), documents: z.array(z.string()) });
export type Uploads = z.infer<typeof Uploads>;

export const NO_UPLOADS: Uploads = { images: [], documents: [] };

// A message the hub sends to its session at a time you picked. It stays until Claude Code has confirmed it, so a hub that dies while it goes sends it again instead of losing it. `problem` says why a try failed, and the hub then waits for you to change it, because a message Claude Code did not confirm may have arrived all the same.
export const Scheduled = z.object({ id: ScheduledId, text: z.string(), uploads: Uploads, sendAt: z.number(), problem: z.string().nullable() });
export type Scheduled = z.infer<typeof Scheduled>;

export function newScheduled({ text, uploads = NO_UPLOADS, sendAt }: { text: string; uploads?: Uploads; sendAt: number }): Scheduled {
	return { id: ScheduledId.parse(randomUUID()), text, uploads, sendAt, problem: null };
}

export function inOrder(messages: Scheduled[]): Scheduled[] {
	return messages.toSorted((a, b) => a.sendAt - b.sendAt);
}

export function nextScheduled(messages: Scheduled[], now: number): Scheduled | undefined {
	return messages.find((message) => message.sendAt <= now && message.problem === null);
}

export function shownScheduled({ id, text, uploads, sendAt, problem }: Scheduled): ScheduledMessage {
	return { id, text, images: uploads.images.length, documents: uploads.documents.map((path) => basename(path)), sendAt, problem };
}

// The entries of the uploads folder a message holds: an image is a file there, and any other file has a folder of its own.
export function heldUploads({ uploads }: Scheduled): string[] {
	return [...uploads.images, ...uploads.documents.map((path) => dirname(path))];
}
