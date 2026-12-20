# Truth Benchmark 1.3.3 배포 안내

앱 소스는 [MIT 라이선스](../LICENSE)로 배포합니다. 외부 의존성과 벤치마크 자료는 각 원본의 조건을 따릅니다.

**공개용 설치판에는 완성된 문제집과 정답, 코딩 테스트, 기존 모델 응답을 넣지 않습니다.** 사용자가 첫 실행에서 원본 다운로드 또는 로컬 파일을 선택합니다. 앱은 지정된 200문항과 1,971개 테스트를 검증해 이 PC에 저장합니다. [첫 실행과 재시도](packs.md) · [빌드 방법](build.md)

## 문제 출처와 공유 제한

| 영역 | 선택한 원본 | 이용 시 확인할 사항 |
|---|---|---|
| 수학 | [MathArena AIME 2025](https://huggingface.co/datasets/MathArena/aime_2025) 30개와 [HuggingFaceH4 AIME 2024](https://huggingface.co/datasets/HuggingFaceH4/aime_2024) 중 20개 | 2025 자료는 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)입니다. 2024 카드에는 별도 라이선스가 없습니다. 원 시험의 앱 재배포 권한은 미확인입니다. |
| 코딩 | [LiveCodeBench](https://huggingface.co/datasets/livecodebench/code_generation_lite)에서 AtCoder 31개, LeetCode 19개 | 카드에는 `cc`만 표기되어 있습니다. [논문 부록 A.1](https://arxiv.org/pdf/2403.07974#page=26)은 학술 목적 이용을 설명합니다. [AtCoder](https://atcoder.jp/tos?lang=en)와 [LeetCode](https://leetcode.com/terms/) 문제·테스트의 일반 재배포 권한은 미확인입니다. |
| 과학 추론 | David Rein 외 연구진의 [공식 GitHub](https://github.com/idavidrein/gpqa#dataset-download)에서 GPQA Diamond 198개 중 50개를 고르고 선택지를 재배열해 평가 지시문을 붙입니다. | [데이터 카드](https://huggingface.co/datasets/Idavidrein/gpqa)에 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)이 명시되어 있습니다. [저자 요청](https://arxiv.org/pdf/2311.12022#page=2)에 따라 예제를 온라인 평문이나 이미지로 공개하지 마세요. 영상에는 분야와 문항 번호만 표시합니다. |
| 지시 이행 | [Google IFEval](https://huggingface.co/datasets/google/IFEval) 앞 50개 | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) 조건에 따라 재배포할 때는 라이선스와 해당 저작권·NOTICE 고지, 수정 표시를 보존합니다. |

원본 다운로드 시 GPQA 연구진이 게시한 ZIP과 README의 정식 열기 안내를 사용합니다. 앱은 이 과정에서 Hugging Face 토큰을 요청하지 않습니다. 외부 모델 서버에 연결하면 평가할 질문이 해당 서버에 전송되므로 서비스의 데이터 보관 조건을 확인하세요.

## 공개할 파일과 고지

- 공개용 빌드 폴더의 `Truth-Benchmark-public-source.zip`과 NSIS 설치 파일을 구분합니다. 로컬 문제집, 다운로드 캐시, 개인 기록, API 키와 개인용 설치 파일은 공유하지 마세요.
- 공개 설치 파일은 [Windows 내장 CPython](https://docs.python.org/3.13/license.html) 3.13.17과 준비 스크립트, 제목·식별자·검증 정보를 포함합니다. `THIRD-PARTY-NOTICES.txt`의 Python·Rust·화면 구성 요소 고지와 `notice-review.txt`가 있다면 그 목록을 배포 전에 확인하세요.
- 최초 준비 시 GitHub와 PyPI 등에서 [WASI Python](https://github.com/brettcannon/cpython-wasi-build/releases/tag/v3.13.17), Wasmtime, IFEval 채점 모듈, NLTK 영어 문장 분리 자료를 받습니다. 원본 AIME를 읽을 때 DuckDB도 받습니다. [다운로드 버전과 해시](../scripts/prepare_grader.py) · [문제집 구성](../scripts/bootstrap.py)
- 공개판은 MP4 저장용 FFmpeg를 포함하지 않습니다. 사용자가 앱에서 원본을 선택해 받거나 PATH의 libx264 지원 FFmpeg를 사용합니다. [설치 및 출시 준비](release.md) 개인판에는 FFmpeg와 과거 기록이 들어갈 수 있습니다. 개인판을 배포하려면 문항과 채점 자료의 허용 범위 외에 [GPLv3 제6조](https://www.gnu.org/licenses/gpl-3.0.html#section6)에 따른 정확한 FFmpeg 빌드의 대응 소스 제공도 검토해야 합니다.