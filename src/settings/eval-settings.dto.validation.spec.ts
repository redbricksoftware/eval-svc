import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { UpdateEvalSettingsDTO } from '@redbricksoftware/eval-svc-shared-dto/eval/eval-settings.dto';

/**
 * M10: exercise `UpdateEvalSettingsDTO` through the SAME ValidationPipe config
 * the settings endpoint uses (main.ts: whitelist + transform). A non-URL
 * ollamaBaseUrl must be rejected at ingest (→ 400) so a bad value never reaches
 * the DB and the read-path SSRF guard, while a valid URL and an explicit `null`
 * (which clears the key) both pass.
 */
describe('UpdateEvalSettingsDTO ollamaBaseUrl validation (M10)', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const meta: ArgumentMetadata = {
    type: 'body',
    metatype: UpdateEvalSettingsDTO,
    data: '',
  };

  const transform = (value: unknown) => pipe.transform(value, meta);

  it('rejects a non-URL ollamaBaseUrl', async () => {
    await expect(transform({ ollamaBaseUrl: 'not a url' })).rejects.toThrow();
  });

  it('rejects a non-http(s) protocol', async () => {
    await expect(
      transform({ ollamaBaseUrl: 'ftp://ollama.example.com' }),
    ).rejects.toThrow();
  });

  it('accepts a valid http URL (bare host, no TLD)', async () => {
    await expect(
      transform({ ollamaBaseUrl: 'http://localhost:11434' }),
    ).resolves.toMatchObject({ ollamaBaseUrl: 'http://localhost:11434' });
  });

  it('accepts null (clears the configured URL)', async () => {
    await expect(transform({ ollamaBaseUrl: null })).resolves.toMatchObject({
      ollamaBaseUrl: null,
    });
  });
});
