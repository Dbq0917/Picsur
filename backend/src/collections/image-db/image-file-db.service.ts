import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { LessThan, Repository } from 'typeorm';
import { EImageDerivativeBackend } from '../../database/entities/images/image-derivative.entity.js';
import { EImageFileBackend } from '../../database/entities/images/image-file.entity.js';

// Touching a derivative more often than this turns cache hits into write
// amplification. Touching less often leaves the cleanup cutoff too imprecise.
const DERIVATIVE_REFRESH_INTERVAL_SECONDS = 60 * 60;

@Injectable()
export class ImageFileDBService {
  private readonly derivativeLocks = new Map<string, Promise<void>>();

  constructor(
    @InjectRepository(EImageFileBackend)
    private readonly imageFileRepo: Repository<EImageFileBackend>,

    @InjectRepository(EImageDerivativeBackend)
    private readonly imageDerivativeRepo: Repository<EImageDerivativeBackend>,
  ) {}

  public async setFile(
    imageId: string,
    variant: ImageEntryVariant,
    file: Buffer,
    filetype: string,
  ): AsyncFailable<true> {
    const imageFile = new EImageFileBackend();
    imageFile.image_id = imageId;
    imageFile.variant = variant;
    imageFile.filetype = filetype;
    imageFile.data = file;

    try {
      await this.imageFileRepo.upsert(imageFile, {
        conflictPaths: ['image_id', 'variant'],
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }

    return true;
  }

  public async getFile(
    imageId: string,
    variant: ImageEntryVariant,
  ): AsyncFailable<EImageFileBackend> {
    try {
      const found = await this.imageFileRepo.findOne({
        where: { image_id: imageId ?? '', variant: variant ?? '' },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');
      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async migrateFile(
    imageId: string,
    sourceVariant: ImageEntryVariant,
    targetVariant: ImageEntryVariant,
  ): AsyncFailable<EImageFileBackend> {
    try {
      const sourceFile = await this.getFile(imageId, sourceVariant);
      if (HasFailed(sourceFile)) return sourceFile;

      sourceFile.variant = targetVariant;
      return await this.imageFileRepo.save(sourceFile);
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async deleteFile(
    imageId: string,
    variant: ImageEntryVariant,
  ): AsyncFailable<EImageFileBackend> {
    try {
      const found = await this.imageFileRepo.findOne({
        where: { image_id: imageId, variant: variant },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');

      await this.imageFileRepo.delete({ image_id: imageId, variant: variant });
      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // This is useful because you dont have to pull the whole image file
  public async getFileTypes(
    imageId: string,
  ): AsyncFailable<{ [key in ImageEntryVariant]?: string }> {
    try {
      const found = await this.imageFileRepo.find({
        where: { image_id: imageId },
        select: ['variant', 'filetype'],
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');

      const result: { [key in ImageEntryVariant]?: string } = {};
      for (const file of found) {
        result[file.variant] = file.filetype;
      }

      return result;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async addDerivative(
    imageId: string,
    key: string,
    filetype: string,
    file: Buffer,
  ): AsyncFailable<EImageDerivativeBackend> {
    const imageDerivative = new EImageDerivativeBackend();
    imageDerivative.image_id = imageId;
    imageDerivative.key = key;
    imageDerivative.filetype = filetype;
    imageDerivative.data = file;
    imageDerivative.last_read = new Date();

    try {
      return await this.imageDerivativeRepo.save(imageDerivative);
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // Returns null when derivative is not found
  public async getDerivative(
    imageId: string,
    key: string,
  ): AsyncFailable<EImageDerivativeBackend | null> {
    try {
      const release = await this.acquireDerivativeLock(imageId, key);
      try {
        const derivative = await this.imageDerivativeRepo.findOne({
          where: { image_id: imageId, key },
        });
        if (!derivative) return null;

        const now = new Date();
        const refreshBefore = new Date(
          now.getTime() - DERIVATIVE_REFRESH_INTERVAL_SECONDS * 1000,
        );

        // Only persist a coarse-grained touch. The conditional update also
        // prevents concurrent readers from writing the same row twice.
        if (derivative.last_read < refreshBefore) {
          await this.imageDerivativeRepo.update(
            {
              image_id: imageId,
              key,
              last_read: LessThan(refreshBefore),
            },
            { last_read: now },
          );
          derivative.last_read = now;
        }

        return derivative;
      } finally {
        release();
      }
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async cleanupDerivatives(
    olderThanSeconds: number,
  ): AsyncFailable<number> {
    try {
      // A row may have been read since its last timestamp write. Keep it for
      // one refresh interval so cleanup cannot evict a freshly-read row.
      const effectiveOlderThanSeconds = Math.max(
        olderThanSeconds,
        DERIVATIVE_REFRESH_INTERVAL_SECONDS,
      );
      const cutoff = new Date(Date.now() - effectiveOlderThanSeconds * 1000);

      const candidates = await this.imageDerivativeRepo.find({
        where: { last_read: LessThan(cutoff) },
        select: ['image_id', 'key'],
      });

      let affected = 0;
      for (const candidate of candidates) {
        const release = await this.acquireDerivativeLock(
          candidate.image_id,
          candidate.key,
        );
        try {
          // Re-check the timestamp under the read lock. If the row was read
          // while cleanup was waiting, this delete becomes a no-op.
          const result = await this.imageDerivativeRepo.delete({
            image_id: candidate.image_id,
            key: candidate.key,
            last_read: LessThan(cutoff),
          });
          affected += result.affected ?? 0;
        } finally {
          release();
        }
      }

      return affected;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  private async acquireDerivativeLock(
    imageId: string,
    key: string,
  ): Promise<() => void> {
    const lockKey = `${imageId}:${key}`;
    const previous = this.derivativeLocks.get(lockKey) ?? Promise.resolve();

    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.derivativeLocks.set(lockKey, tail);

    await previous;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseCurrent();

      if (this.derivativeLocks.get(lockKey) === tail) {
        this.derivativeLocks.delete(lockKey);
      }
    };
  }
}
