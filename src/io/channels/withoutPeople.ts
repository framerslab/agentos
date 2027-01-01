/**
 * @module agentos/io/channels/withoutPeople
 */

/** What stands for a person in a channel's error: an address, a UUID, or a phone, chat or user number. */
const PERSON = /[^\s@<>"',;:]{1,64}@[^\s@<>"',;]+|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\+?\d[\d ().-]{6,}\d/gi;

/** A channel's error text without the addresses, numbers and ids of the people it writes to. */
export function withoutPeople(text: string): string {
  return text.replace(PERSON, '[address, number or id]');
}
