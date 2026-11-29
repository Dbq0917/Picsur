import { MigrationInterface, QueryRunner } from 'typeorm';

export class V058A1795996800000 implements MigrationInterface {
  name = 'V058A1795996800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "e_image_backend" ADD "is_committed" boolean NOT NULL DEFAULT true`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "e_image_backend" DROP COLUMN "is_committed"`,
    );
  }
}
