import { Router } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import type { AttachmentStore } from '../../chat/attachment-store.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';

const AttachmentParams = z.strictObject({ attachmentId: z.uuid() });

/**
 * Authenticated download / preview for persisted chat attachments. Mounted at /chat/attachments.
 *
 *   GET /chat/attachments/:attachmentId               inline for images, attachment (download) for PDFs
 *   GET /chat/attachments/:attachmentId?download=1    force attachment download
 *
 * Always served as an untrusted upload (nosniff + sandbox CSP).
 */
export function chatAttachmentRoutes(deps: {
  readonly auth: Auth;
  readonly attachments: AttachmentStore;
}): Router {
  const router = Router();
  const user = authenticate(deps.auth, ['user']);

  router.get('/:attachmentId', user, async (req, res, next) => {
    try {
      const { attachmentId } = AttachmentParams.parse(req.params);
      const found = await deps.attachments.readForUser(attachmentId, req.auth!.session.userId);
      if (!found) throw new HttpError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');

      const forceDownload = req.query['download'] === '1' || req.query['download'] === 'true';
      const isInlineImage = found.meta.mimeType.startsWith('image/');
      const disposition = !isInlineImage || forceDownload ? 'attachment' : 'inline';
      const safeName = found.meta.filename.replace(/["\\\r\n]/g, '_');
      const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_');

      res.set('Content-Type', found.meta.mimeType);
      res.set('Content-Disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Security-Policy', 'sandbox');
      res.set('Cache-Control', 'no-store');
      res.send(found.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        next(new HttpError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found'));
        return;
      }
      next(error);
    }
  });

  return router;
}
