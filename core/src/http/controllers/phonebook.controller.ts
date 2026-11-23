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

/** Body of POST /blocked */
export const blockContactSchema = z.object({
  blockedAddress: address,
  name: z.string().trim().max(64).optional(),
});

/** Body of DELETE /blocked */
export const unblockContactSchema = z.object({
  blockedAddress: address,
});

type ContactBody = z.infer<typeof contactSchema>;
type DeleteBody = z.infer<typeof deleteContactSchema>;
type BlockContactBody = z.infer<typeof blockContactSchema>;
type UnblockContactBody = z.infer<typeof unblockContactSchema>;

/** Set by the authenticate middleware, which runs before every phonebook route. */
const userIdOf = (req: Request): string => req.auth!.session.userId;
const walletIdOf = (req: Request): string => req.auth?.session.address ? req.auth.session.address.toLowerCase() : '*';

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

  const listBlocked: RequestHandler = (req, res) => {
    res.json({ blocked: phonebook.listBlocked(userIdOf(req), walletIdOf(req)) });
  };

  const block: RequestHandler = (req, res) => {
    res.status(201).json({ blocked: phonebook.block(userIdOf(req), walletIdOf(req), req.body as BlockContactBody) });
  };

  const unblock: RequestHandler = (req, res) => {
    phonebook.unblock(userIdOf(req), walletIdOf(req), (req.body as UnblockContactBody).blockedAddress);
    res.status(204).end();
  };

  return { list, add, update, remove, listBlocked, block, unblock };
}
