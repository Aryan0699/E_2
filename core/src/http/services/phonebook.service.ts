import { HttpError } from '../errors.js';
import {
  addContact,
  deleteContact,
  getContact,
  listContacts,
  updateContact,
  type ContactInput,
  type PhonebookContact,
} from '../../phonebook/database.js';

/**
 * Phonebook logic between the controller and the database: turns "not found" /
 * "already exists" results into HTTP errors. Every call is scoped to one user.
 */
export class PhonebookService {
  list(userId: string): PhonebookContact[] {
    return listContacts(userId);
  }

  add(userId: string, input: ContactInput): PhonebookContact {
    if (!addContact(userId, input)) throw new HttpError(409, 'CONTACT_EXISTS', 'A contact with this name exists');
    return getContact(userId, input.name)!;
  }

  update(userId: string, input: ContactInput): PhonebookContact {
    if (!updateContact(userId, input)) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'No contact with this name');
    return getContact(userId, input.name)!;
  }

  remove(userId: string, name: string): void {
    if (!deleteContact(userId, name)) throw new HttpError(404, 'CONTACT_NOT_FOUND', 'No contact with this name');
  }
}
