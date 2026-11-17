/**
 * Phonebook: per-user mapping of contact name → address, stored in
 * the encrypted app database. HTTP layer lives in http/routes|controllers|services.
 */
export * from './database.js';
export { PhonebookService } from '../http/services/phonebook.service.js';
export { phonebookRoutes } from '../http/routes/phonebook.routes.js';
