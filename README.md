<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).

## Manual smoke test (Ollama)

Spec §12.3 of `meta/docs/superpowers/specs/2026-05-10-eval-svc-design.md` defers
the manual smoke procedure here. The recipe below exercises MCP server + client
+ Ollama driver + validation + persistence in one round-trip.

Prereqs: eval-svc running on `:3002`, Postgres + Redis up, a tool-capable
Ollama model pulled locally.

```bash
ollama pull llama3.1:8b
curl -s http://localhost:11434/api/tags | jq '.models[].name'  # confirm
```

Create a test case. **Every entry in `tools[]` must have a non-empty
`description`** — class-validator rejects empty/missing descriptions with
`tools.0.description must be longer than or equal to 1 characters`.

```bash
TC_ID=$(curl -s -X POST http://localhost:3002/test-cases \
  -H 'Content-Type: application/json' \
  -H 'X-User-Id: smoke' \
  -d '{
    "name": "smoke-ollama-1",
    "inputType": "TEXT",
    "inputs": {"text": "Bill Acme $100"},
    "expectedToolName": "create_invoice",
    "expectedArgs": {"customer_name": "Acme", "amount_usd": 100},
    "validationRules": {
      "fields": [
        {"path": "$.customer_name", "presence": "REQUIRED", "matcher": "EQUALS", "expected": "Acme"},
        {"path": "$.amount_usd", "presence": "REQUIRED", "matcher": "EQUALS", "expected": 100}
      ]
    },
    "tools": [{
      "name": "create_invoice",
      "description": "Create an invoice for a customer with a USD amount.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "customer_name": {"type": "string"},
          "amount_usd": {"type": "number"}
        },
        "required": ["customer_name", "amount_usd"]
      }
    }]
  }' | jq -r .id)

curl -s -X POST http://localhost:3002/test-cases/$TC_ID/dry-run \
  -H 'Content-Type: application/json' \
  -d '{"provider": "OLLAMA", "modelId": "llama3.1:8b"}' \
  | jq '{status, capturedToolName, capturedToolArgs, tokensIn, tokensOut, costUsd, errorCode, validationPassed: .validationDetail.passed}'

curl -s -X DELETE http://localhost:3002/test-cases/$TC_ID -H 'X-User-Id: smoke'
```

Expected: `status` is `PASSED` (or `FAILED` if the model maps but values don't
match — both prove the stack worked end-to-end), `costUsd` is `0`, `errorCode`
is `null`. `errorCode=MODEL_TOOL_UNSUPPORTED` means the chosen model can't tool-call.
