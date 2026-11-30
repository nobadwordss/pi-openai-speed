# Pi OpenAI Speed

[English](README.md)

Pi의 내장 **OpenAI Responses** 요청에 Fast·Ultrafast를 선택하는 `/speed` 확장입니다. 모델, 추론 강도, 로그인 방식을 바꾸지 않습니다. Pi 1.7.0과 Node.js 22에서 검증했습니다. 레거시 `openai-codex`, Codex CLI, 프록시와 다른 공급자는 지원하지 않습니다. OpenAI 및 Pi와 별개의 프로젝트입니다.

## 설치와 시험 실행

태그가 붙은 소스 버전을 Pi에 설치합니다.

```sh
pi install git:github.com/nobadwordss/pi-openai-speed@v0.1.0
```

npm 게시 후에는 `pi install npm:pi-openai-speed`로도 설치할 수 있습니다. 로컬 체크아웃에서 한 번만 불러오려면 다음 명령을 사용하세요.

```sh
pi --offline --no-extensions -e "$PWD"
```

`--offline`은 네트워크 샌드박스가 아닙니다. 목록을 확인하거나 프롬프트를 보내면 평소와 같이 OpenAI에 연결할 수 있습니다.

## 사용

1. Pi 내장 `openai` 모델을 선택합니다. **Sign in with ChatGPT**로 로그인했다면 `/speed` → **Check available speeds**를 선택합니다. 이 동작만 기존 로그인으로 `GET https://api.openai.com/v1/models`를 한 번 보냅니다. 단순히 메뉴를 열거나 닫을 때는 요청하지 않습니다.
2. 계정 목록이 지원한다고 표시한 모드 중에서 Fast 또는 Ultrafast를 고릅니다. 목록을 다시 확인하면 Standard부터 시작하며 이전 유료 선택을 자동으로 복원하지 않습니다.
3. `/speed status`로 선택과 마지막 관측을 확인합니다. `/speed standard`는 확장이 티어를 추가하지 않게 합니다. Fast·Ultrafast 요청은 백그라운드 요청을 포함해 비용이나 요금제 사용량을 높일 수 있습니다.

| 명령 | 동작 |
| --- | --- |
| `/speed` | 속도 선택 또는 지원 목록 확인 |
| `/speed standard` | 본문을 그대로 둠. `default`를 강제하지 않음 |
| `/speed fast` | 지원되고 기존 티어가 없을 때 `service_tier: "priority"` 추가 |
| `/speed ultrafast` | 지원되고 기존 티어가 없을 때 `service_tier: "ultrafast"` 추가 |
| `/speed status` | 선택, 페이로드 훅의 동작, 서버가 보고한 티어 표시. 네트워크 요청 없음 |

같은 세션의 `/reload`에서 확인된 목록과 선택은 경로와 인증 검사를 통과하면 메모리로 이어집니다. 새 세션·resume·fork는 Standard로 시작합니다. 미지원 모델로 바꿔도 더 낮은 유료 모드로 자동 전환하지 않습니다. 인증 종류나 출처 변경, 인증 해제가 감지되면 선택과 목록을 초기화합니다. 같은 인증 종류·출처에서 계정이나 요금제가 바뀌는 경우는 감지할 수 없으므로, 변경 전에 Standard로 돌린 뒤 다시 확인하세요.

내장 **API 키** 사용 시에는 계정 목록을 조회하지 않습니다. GPT‑6.2 Sol·Astra에 로컬 호환 목록을 사용하며, API 권한을 보장하지 않습니다.

## 요청과 개인정보

- 기존 `service_tier`는 덮어쓰지 않습니다. 상태의 **선택**은 요청 의도, **payload hook**은 확장이 한 일, **reported tier**는 서버 보고값입니다. 실제 처리 속도나 과금의 증거가 아니며, 최근 훅과 보고값은 요청 ID로 연결되지 않습니다.
- OAuth 조회에는 Pi가 해석한 기존 인증만 사용합니다. 리디렉션·재시도·API 키 폴백이 없으며, 인증을 해석할 때 Pi 자체가 토큰을 갱신할 수 있습니다. 확장은 인증 정보나 원본 목록을 디스크에 저장하지 않고 텔레메트리를 보내지 않습니다.
- 정확한 모델과 티어를 확인하고, 다른 경로에 같은 모델 ID가 있거나 OAuth 인증·계정 헤더가 충돌하면 요청에 개입하지 않습니다. [Pi의 요청 훅](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md#before_provider_request)으로는 최종 송신 인증과 목적지를 확인할 수 없습니다.

## 검증과 배포

`npm test`는 합성 목록으로 단위 테스트를 실행합니다. Pi 자체를 사용하는 통합 테스트와 네트워크 격리 절차는 [영문 README](README.md#development-and-distribution)를 보세요. `npm pack --dry-run`은 배포 파일 목록을 보여줍니다. 소스는 [MIT](LICENSE) 라이선스로 제공됩니다.
