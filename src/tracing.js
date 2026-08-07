import { trace, context, SpanStatusCode } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { AlwaysOnSampler, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { PrismaInstrumentation } from "@prisma/instrumentation";

const ENABLED = process.env.TRACING !== "0";

export const counters = { spans: 0 };
let tracer = null;

if (ENABLED) {
  const processor = new SimpleSpanProcessor({
    export(batch, done) {
      counters.spans += batch.length;
      done({ code: 0 });
    },
    shutdown: () => Promise.resolve(),
  });

  const provider = new NodeTracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [processor],
  });
  provider.register();
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [new PrismaInstrumentation()],
  });
  tracer = trace.getTracer("desync-repro");
}

export const tracingEnabled = ENABLED;

export async function withSpan(name, fn) {
  if (!tracer) return fn();
  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await fn();
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
