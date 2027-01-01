/**
 * mirakcのOpenAPIに載っていないパスの型。openapi-fetchに渡すパスの型（{@link MirakcPaths}）を作る。
 *
 * @module
 */
import type { components, paths } from './openapi-types';

type Schemas = components['schemas'];

interface NoParams {
  query?: never;
  header?: never;
  path?: never;
  cookie?: never;
}
type Reply<Status extends number, Body> = Record<
  Status,
  { headers: Record<string, unknown>; content: { 'application/json': Body } }
>;
interface EmptyReply {
  200: { headers: Record<string, unknown>; content?: never };
}

/**
 * mirakc 3.4.92の`/api/docs`（openapi.json）が出さないパス。応答と入力の形は、同じファイルのcomponents/schemasにある
 * （timeshiftと録画予約のAPIはmirakcが実装しているが、パスの一覧に載っていない）。mirakcの版を上げるときに、
 * openapi.jsonに載ったか確かめて、載ったらここから外す
 */
export interface UndocumentedPaths {
  '/timeshift': {
    parameters: NoParams;
    get: { parameters: NoParams; responses: Reply<200, Schemas['WebTimeshiftRecorder'][]> };
  };
  '/timeshift/{recorder}': {
    parameters: NoParams;
    get: {
      parameters: { query?: never; header?: never; path: { recorder: string }; cookie?: never };
      responses: Reply<200, Schemas['WebTimeshiftRecorder']>;
    };
  };
  '/timeshift/{recorder}/records': {
    parameters: NoParams;
    get: {
      parameters: { query?: never; header?: never; path: { recorder: string }; cookie?: never };
      responses: Reply<200, Schemas['WebTimeshiftRecord'][]>;
    };
  };
  '/timeshift/{recorder}/records/{id}': {
    parameters: NoParams;
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: { recorder: string; id: number };
        cookie?: never;
      };
      responses: Reply<200, Schemas['WebTimeshiftRecord']>;
    };
  };
  '/recording/schedules': {
    parameters: NoParams;
    get: { parameters: NoParams; responses: Reply<200, Schemas['WebRecordingSchedule'][]> };
    post: {
      parameters: NoParams;
      requestBody: { content: { 'application/json': Schemas['WebRecordingScheduleInput'] } };
      responses: Reply<201, Schemas['WebRecordingSchedule']>;
    };
  };
  '/recording/schedules/{programId}': {
    parameters: NoParams;
    get: {
      parameters: { query?: never; header?: never; path: { programId: number }; cookie?: never };
      responses: Reply<200, Schemas['WebRecordingSchedule']>;
    };
    delete: {
      parameters: { query?: never; header?: never; path: { programId: number }; cookie?: never };
      responses: EmptyReply;
    };
  };
  '/recording/recorders': {
    parameters: NoParams;
    get: { parameters: NoParams; responses: Reply<200, Schemas['WebRecordingRecorder'][]> };
    post: {
      parameters: NoParams;
      requestBody: { content: { 'application/json': Schemas['WebRecordingScheduleInput'] } };
      responses: Reply<201, Schemas['WebRecordingRecorder']>;
    };
  };
  '/recording/recorders/{programId}': {
    parameters: NoParams;
    delete: {
      parameters: { query?: never; header?: never; path: { programId: number }; cookie?: never };
      responses: EmptyReply;
    };
  };
}

/** openapi-fetchに渡すパスの型（OpenAPIにあるものと、載っていないもの。`/api`は基準のURLに含める） */
export type MirakcPaths = paths & UndocumentedPaths;
