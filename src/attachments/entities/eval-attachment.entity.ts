import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('eval_attachments')
export class EvalAttachmentEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 64, unique: true })
  sha256!: string;

  @Column({ type: 'varchar', length: 64 })
  mimeType!: string;

  @Column({ type: 'int' })
  byteSize!: number;

  @Column({ type: 'int', nullable: true })
  width!: number | null;

  @Column({ type: 'int', nullable: true })
  height!: number | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  filename!: string | null;

  @Column({ type: 'bytea' })
  data!: Buffer;

  @Column({ type: 'timestamptz' })
  createdAt!: Date;
}
