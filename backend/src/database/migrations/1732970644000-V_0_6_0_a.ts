import { MigrationInterface, QueryRunner } from 'typeorm';

export class V060A1732970644000 implements MigrationInterface {
  name = 'V060A1732970644000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "e_image_backend" ADD "status" character varying NOT NULL DEFAULT 'ready'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "e_image_backend" DROP COLUMN "status"`,
    );
  }
}
