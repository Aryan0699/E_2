import type { Request, RequestHandler } from 'express';
import { isAddress } from 'viem';
import { z } from 'zod';
import type { PhonebookService } from '../services/phonebook.service.js';

export interface PhonebookControllerDeps {
  readonly phonebook: PhonebookService;
}

const name = z.string().transform((value) => value.normalize('NFKC').toLowerCase())
  .pipe(z.string().min(1).max(64).refine((value) => !/\s/u.test(value), 'Whitespace is not allowed in names'));
const address = z
  .string()
  .refine((value) => !/\s/u.test(value), 'Whitespace is not allowed in addresses')
  .refine((value) => isAddress(value, { strict: false }), 'must be a 0x address')
  .transform((value) => value.toLowerCase());

/** Body of POST /add and PUT /update. */
export const contactSchema = z.object({ name, address });
/** Body of DELETE /delete. */
// Existing contacts with spaces can still be removed after the new naming rule.
export const deleteContactSchema = z.object({ name: z.string().min(1).max(64) });

/** Body of POST /blocked */
export const blockContactSchema = z.object({
  blockedAddress: address,
  name: z.union([z.literal(''), name]).optional(),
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
