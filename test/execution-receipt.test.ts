import { describe, expect, it } from 'vitest';
import { verifyExecutionReceipt } from '../src/templates/execution-receipt.js';

const expected = {taskId:'example-task', personaSha256:'a'.repeat(64), model:'brief-alias'};
const attempt = {request_id:'request-1',persona_sha256:expected.personaSha256,requested_model:expected.model,reported_model:'served-model'};
const verify = (model_attempts:unknown[],task_id=expected.taskId) => verifyExecutionReceipt({task_id,model_attempts},expected);

describe('verified smoke and comparison receipts',()=>{
  it('verifies the requested alias while preserving the provider-reported model',()=>{
    expect(verify([attempt])).toEqual({verification:'verified',task_id:expected.taskId,model_attempts:[attempt]});
  });
  it('requires evidence for every model call and distinguishes drift from missing history',()=>{
    expect(verify([]).verification).toBe('unavailable');
    expect(verify([attempt,{request_id:null}]).verification).toBe('unavailable');
    expect(verify([attempt,{...attempt,persona_sha256:'b'.repeat(64)}]).verification).toBe('mismatch');
    expect(verify([{...attempt,requested_model:'other'}]).verification).toBe('mismatch');
    expect(verify([attempt],'other-task').verification).toBe('mismatch');
  });
});
