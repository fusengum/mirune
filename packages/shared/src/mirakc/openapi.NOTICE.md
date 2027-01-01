# openapi.jsonとopenapi-types.d.tsの帰属

`openapi.json`は、mirakc 3.4.92が`GET /api/docs`で返すOpenAPIの定義で、mirakcのイメージから取得したもの（`packages/shared/scripts/fetch-mirakc-openapi.sh`）。`openapi-types.d.ts`は、それから`openapi-typescript`で作った型。どちらもmirakcのソースコードに由来する。

- 出典：<https://github.com/mirakc/mirakc>（Contributors of mirakc）
- ライセンス：MIT またはApache-2.0（`Cargo.toml`の`license = "MIT OR Apache-2.0"`）。Miruneは、そのうちMITを選ぶ。全文は次のとおり（上流の`LICENSE-MIT`）。Apache-2.0の全文は、上流の`LICENSE-APACHE`にある。

```text
Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```
