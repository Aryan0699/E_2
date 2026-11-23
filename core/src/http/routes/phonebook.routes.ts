import { Router } from 'express';
import type { Auth } from '../../auth.js';
import {
  blockContactSchema,
  contactSchema,
  createPhonebookController,
  deleteContactSchema,
  unblockContactSchema,
  type PhonebookControllerDeps,
} from '../controllers/phonebook.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

/**
 * Mounted at /phonebook. Every route needs a user token; each user sees only their own contacts.
 *
 *   GET    /phonebook/         list contacts
 *   POST   /phonebook/add      { name, address }  → 201, 409 if the name exists
 *   PUT    /phonebook/update   { name, address }  → 404 if the name doesn't exist
 *   DELETE /phonebook/delete   { name }           → 204, 404 if the name doesn't exist
 *   GET    /phonebook/blocked                     → 200, list blocked contacts
 *   POST   /phonebook/blocked  { blockedAddress, name? } → 201
 *   DELETE /phonebook/blocked  { blockedAddress } → 204
 */
export function phonebookRoutes(deps: PhonebookControllerDeps & { readonly auth: Auth }): Router {
  const controller = createPhonebookController(deps);
  const router = Router();
  router.use(authenticate(deps.auth, ['user']));

  router.get('/', controller.list);
  router.post('/add', validateBody(contactSchema), controller.add);
  router.put('/update', validateBody(contactSchema), controller.update);
  router.delete('/delete', validateBody(deleteContactSchema), controller.remove);

  router.get('/blocked', controller.listBlocked);
  router.post('/blocked', validateBody(blockContactSchema), controller.block);
  router.delete('/blocked', validateBody(unblockContactSchema), controller.unblock);

  return router;
}
