import { ServiceUnavailableException } from '@nestjs/common';
import type { AiService } from '@nestjs/ai';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { Request, Response } from 'express';
import type { EvalSettingsService } from '../settings/eval-settings.service.js';
import {
  createUnconfiguredSentinelModel,
  EVAL_COPILOT_TOOL_NAMES,
} from './ai.constants.js';
import { EvalAiController } from './eval-ai.controller.js';

describe('EvalAiController & ai.constants', () => {
  function makeController(resolvedOverrides: Record<string, unknown> = {}) {
    const resolved = {
      judgeModelProvider: EvalProviderENUM.ANTHROPIC,
      judgeModelId: 'claude-sonnet-4-20250514',
      anthropicApiKey: 'sk-ant-test',
      openaiApiKey: null,
      geminiApiKey: null,
      ollamaBaseUrl: null,
      ...resolvedOverrides,
    };
    const settings = {
      getResolved: jest.fn().mockResolvedValue(resolved),
    };
    const builtModel = { provider: 'mock', modelId: 'mock' };
    const modelFactory = {
      build: jest.fn().mockReturnValue(builtModel),
    };
    const pipeUIMessageStreamToResponse = jest
      .fn()
      .mockResolvedValue(undefined);
    const ai = {
      streamText: jest.fn().mockReturnValue({ pipeUIMessageStreamToResponse }),
    };
    const controller = new EvalAiController(
      ai as unknown as AiService,
      settings as unknown as EvalSettingsService,
      modelFactory,
    );
    return {
      controller,
      settings,
      modelFactory,
      ai,
      builtModel,
      pipeUIMessageStreamToResponse,
    };
  }

  describe('status()', () => {
    it('reports enabled: true when a cloud provider has an API key', async () => {
      const { controller } = makeController();
      await expect(controller.status()).resolves.toEqual({
        enabled: true,
        provider: EvalProviderENUM.ANTHROPIC,
        model: 'claude-sonnet-4-20250514',
      });
    });

    it('reports enabled: false when a cloud provider has no API key', async () => {
      const { controller } = makeController({
        judgeModelProvider: EvalProviderENUM.OPENAI,
        judgeModelId: 'gpt-4o-mini',
        openaiApiKey: null,
      });
      await expect(controller.status()).resolves.toEqual({
        enabled: false,
        provider: EvalProviderENUM.OPENAI,
        model: 'gpt-4o-mini',
      });
    });

    it('uses ollamaBaseUrl presence rather than API key for OLLAMA provider', async () => {
      const enabledCtrl = makeController({
        judgeModelProvider: EvalProviderENUM.OLLAMA,
        judgeModelId: 'llama3.1:8b',
        ollamaBaseUrl: 'http://localhost:11434',
      });
      await expect(enabledCtrl.controller.status()).resolves.toEqual({
        enabled: true,
        provider: EvalProviderENUM.OLLAMA,
        model: 'llama3.1:8b',
      });

      const disabledCtrl = makeController({
        judgeModelProvider: EvalProviderENUM.OLLAMA,
        judgeModelId: 'llama3.1:8b',
        ollamaBaseUrl: null,
      });
      await expect(disabledCtrl.controller.status()).resolves.toEqual({
        enabled: false,
        provider: EvalProviderENUM.OLLAMA,
        model: 'llama3.1:8b',
      });
    });
  });

  describe('chat()', () => {
    const req = { headers: {} } as unknown as Request;
    const res = {} as unknown as Response;

    it('throws ServiceUnavailableException when cloud provider API key is missing', async () => {
      const { controller, ai } = makeController({
        judgeModelProvider: EvalProviderENUM.GEMINI,
        judgeModelId: 'gemini-2.0-flash',
        geminiApiKey: null,
      });
      await expect(controller.chat({ messages: [] }, req, res)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(ai.streamText).not.toHaveBeenCalled();
    });

    it('streams plain ModelMessage arrays with scoped read-only tools', async () => {
      const {
        controller,
        modelFactory,
        ai,
        builtModel,
        pipeUIMessageStreamToResponse,
      } = makeController();
      const rawMessages = [{ role: 'user', content: 'Summarize run 1' }];

      await controller.chat({ messages: rawMessages }, req, res);

      expect(modelFactory.build).toHaveBeenCalledWith({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4-20250514',
        apiKey: 'sk-ant-test',
        ollamaBaseUrl: undefined,
      });
      expect(ai.streamText).toHaveBeenCalledWith(
        expect.objectContaining({
          label: 'eval-copilot',
          model: builtModel,
          messages: rawMessages,
          tools: [...EVAL_COPILOT_TOOL_NAMES],
          caller: { request: req, scopes: ['internal'] },
          maxSteps: 6,
          budget: { maxTokens: 32_000 },
        }),
      );
      expect(pipeUIMessageStreamToResponse).toHaveBeenCalledWith(res);
    });

    it('converts UIMessage arrays (with parts) and defaults missing messages to []', async () => {
      const { controller, ai } = makeController();
      await controller.chat(
        {
          messages: [
            {
              id: 'm1',
              role: 'user',
              parts: [{ type: 'text', text: 'List test cases' }],
            },
          ],
        },
        req,
        res,
      );
      expect(ai.streamText).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: 'List test cases' }],
            },
          ],
        }),
      );

      await controller.chat({}, req, res);
      expect(ai.streamText).toHaveBeenLastCalledWith(
        expect.objectContaining({ messages: [] }),
      );
    });

    it('defaults OLLAMA base URL to localhost:11434 when unset', async () => {
      const { controller, modelFactory } = makeController({
        judgeModelProvider: EvalProviderENUM.OLLAMA,
        judgeModelId: 'llama3.1:8b',
        ollamaBaseUrl: null,
      });

      await controller.chat({ messages: [] }, req, res);

      expect(modelFactory.build).toHaveBeenCalledWith({
        provider: EvalProviderENUM.OLLAMA,
        modelId: 'llama3.1:8b',
        apiKey: undefined,
        ollamaBaseUrl: 'http://localhost:11434',
      });
    });
  });

  describe('createUnconfiguredSentinelModel()', () => {
    it('rejects both doGenerate and doStream with ServiceUnavailableException', async () => {
      const sentinel = createUnconfiguredSentinelModel();
      expect(sentinel.provider).toBe('unconfigured');
      expect(sentinel.modelId).toBe('unconfigured');

      await expect(sentinel.doGenerate({ prompt: [] })).rejects.toThrow(
        ServiceUnavailableException,
      );
      await expect(sentinel.doStream({ prompt: [] })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});
