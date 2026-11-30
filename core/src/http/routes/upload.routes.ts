import express, { Router } from 'express';
import type { Auth } from '../../auth.js';
import { createUploadController, type UploadControllerDeps } from '../controllers/upload.controller.js';
import { authenticate } from '../middleware/authenticate.js';

/** Largest file accepted (images and PDFs). Over this, express.raw answers 413 before the controller runs. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export function uploadRoutes(deps: UploadControllerDeps & { readonly auth: Auth }): Router {
  const controller = createUploadController(deps);
  const router = Router();

  router.get('/capacity', authenticate(deps.auth, ['user']), controller.capacity);
  router.delete('/:uploadId', authenticate(deps.auth, ['user']), controller.discard);

  router.post(
    '/',
    // Auth before reading the body: unauthenticated clients can't make us buffer 10 MB.
    authenticate(deps.auth, ['user']),
    // Read any Content-Type as raw bytes; the controller decides what the file really is.
    express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    controller.upload,
  );

  return router;
}
