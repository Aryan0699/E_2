import type { Request, RequestHandler } from 'express';
import { isAddress } from 'viem';
import { z } from 'zod';
import type { PhonebookService } from '../services/phonebook.service.js';

export interface PhonebookControllerDeps {
  readonly phonebook: PhonebookService;
}

const name = z.string().trim().min(1).max(64);
const address = z
  .string()
  .trim()
  .refine((value) => isAddress(value, { strict: false }), 'must be a 0x address')
  .transform((value) => value.toLowerCase());

/** Body of POST /add and PUT /update. */
export const contactSchema = z.object({ name, address });
/** Body of DELETE /delete. */
export const deleteContactSchema = z.object({ name });

type ContactBody = z.infer<typeof contactSchema>;
type DeleteBody = z.infer<typeof deleteContactSchema>;

/** Set by the authenticate middleware, which runs before every phonebook route. */
const userIdOf = (req: Request): string => req.auth!.session.userId;

export function createPhonebookController({ phonebook }: PhonebookControllerDeps) {
  const list: RequestHandler = (req, res) => {
    res.json({ contacts: phonebook.list(userIdOf(req)) });
  };

  const add: RequestHandler = (req, res) => {
    res.status(201).json({ contact: phonebook.add(userIdOf(req), req.body as ContactBody) });
  };

  const update: RequestHandler = (req, res) => {
    res.json({ contact: phonebook.update(userIdOf(req), req.body as ContactBody) });
  };

  const remove: RequestHandler = (req, res) => {
    phonebook.remove(userIdOf(req), (req.body as DeleteBody).name);
    res.status(204).end();
  };

  return { list, add, update, remove };
}
