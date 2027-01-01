import type { operations } from "./schema.generated";

/** The JSON body an operation takes. */
export type JsonBody<Op extends keyof operations> = operations[Op] extends {
	requestBody?: { content: { "application/json": infer Body } };
}
	? Body
	: never;

/** The JSON an operation answers with `Status`, as the contract has it: a type for a parsed reply, not a check. */
export type JsonReply<
	Op extends keyof operations,
	Status extends keyof operations[Op]["responses"],
> = operations[Op]["responses"][Status] extends { content: { "application/json": infer Reply } } ? Reply : never;
