# Pi OpenAI Fast

[English](README.md)

Pi의 내장 **OpenAI Responses** 요청에 Fast·Ultrafast를 선택하는 `/speed` 확장입니다. 모델, 추론 강도, 로그인 방식을 바꾸지 않습니다. Pi 1.7.0과 Node.js 22에서 검증했습니다. 레거시 `openai-codex`, Codex CLI, 프록시와 다른 공급자는 지원하지 않습니다. OpenAI 및 Pi와 별개의 프로젝트입니다.

## 설치와 시험 실행

npm에서 설치합니다.

```sh
pi install npm:@nobadwords/pi-openai-fast
```

0.1.0은 `pi-openai-speed`라는 이름으로 게시됐습니다. 로컬 체크아웃에서 한 번만 불러오려면 다음 명령을 사용하세요.

```sh
pi --offline --no-extensions -e "$PWD"
```

`--offline`은 네트워크 샌드박스가 아닙니다. 목록을 확인하거나 프롬프트를 보내면 평소와 같이 OpenAI에 연결할 수 있습니다.

## 사용

1. Pi 내장 `openai` 모델을 선택합니다. **Sign in with ChatGPT**로 로그인했다면 `/speed` → **Check available speeds**를 선택합니다. 이 동작만 기존 로그인으로 `GET https://api.openai.com/v1/models`를 한 번 보냅니다. 단순히 메뉴를 열거나 닫을 때는 요청하지 않습니다.
2. 계정 목록이 지원한다고 표시한 모드 중에서 Fast 또는 Ultrafast를 고릅니다. 목록을 다시 확인하면 Standard부터 시작하며 이전 유료 선택을 자동으로 복원하지 않습니다.
3. `/speed status`로 현재 선택을 확인합니다. `/speed standard`는 확장이 티어를 추가하지 않게 합니다. Fast·Ultrafast 요청은 백그라운드 요청을 포함해 비용이나 요금제 사용량을 높일 수 있습니다.

| 명령 | 동작 |
| --- | --- |
| `/speed` | 속도 선택 또는 지원 목록 확인 |
| `/speed standard` | 본문을 그대로 둠. `default`를 강제하지 않음 |
| `/speed fast` | 지원되고 기존 티어가 없을 때 `service_tier: "priority"` 추가 |
| `/speed ultrafast` | 지원되고 기존 티어가 없을 때 `service_tier: "ultrafast"` 추가 |
| `/speed status` | 현재 선택과 지원 여부 표시 |

속도 선택은 세션에만 적용됩니다. 새 세션을 열거나 기존 세션을 재개·분기하면 Standard에서 시작합니다. 같은 세션에서 `/reload`할 때 OpenAI 경로와 인증 종류·출처가 유지되면 확인한 목록과 속도 선택을 메모리에서 이어받습니다. 속도는 세션이 한가할 때 바꿀 수 있습니다. 선택한 속도를 지원하지 않는 모델로 바꾸면 선택이 비활성화됩니다. 목록 조회 실패, 인증 해제, 감지된 인증 종류나 출처 변경은 확인된 목록을 지웁니다. ChatGPT 계정이나 요금제를 바꾼 뒤에는 목록을 다시 확인하세요.

내장 **API 키**로는 GPT‑6.2 Sol·Astra에 로컬 호환 목록을 사용합니다. 목록 조회 없이 Fast 또는 Ultrafast를 선택할 수 있습니다.

## 요청과 개인정보

- 하단 상태와 `/speed status`에는 선택값이 표시됩니다. 요청에 이미 지정된 `service_tier`는 보존합니다. `/speed status`는 마지막 요청 훅의 처리와 완료 응답에서 서버가 보고한 티어를 구분합니다. 예를 들어 Fast를 선택해도 `priority inserted`와 `last reported tier: default`가 함께 표시될 수 있습니다. 선택값은 처리 속도나 과금을 보장하지 않으며, 서버 보고값이 없으면 추정하지 않습니다.
- OAuth 조회에는 Pi가 해석한 기존 인증만 사용합니다. 리디렉션·재시도·API 키 폴백이 없으며, 인증을 해석할 때 Pi 자체가 토큰을 갱신할 수 있습니다. 확장은 인증 정보나 원본 목록을 디스크에 저장하지 않고 텔레메트리를 보내지 않습니다.
- 정확한 모델과 티어를 확인하고, 다른 경로에 같은 모델 ID가 있거나 OAuth 인증·계정 헤더가 충돌하면 요청에 개입하지 않습니다. [Pi의 요청 훅](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md#before_provider_request)으로는 최종 송신 인증과 목적지를 확인할 수 없습니다.

## 검증과 배포

`npm test`는 합성 목록으로 단위 테스트를 실행합니다. Pi 자체를 사용하는 통합 테스트와 네트워크 격리 절차는 [영문 README](README.md#development-and-distribution)를 보세요. `npm pack --dry-run`은 배포 파일 목록을 보여줍니다. 소스는 [MIT](LICENSE) 라이선스로 제공됩니다.
