export function buildOpenApiSpec() {
  const errorSchema = {
    type: 'object',
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', example: 'VALIDATION_ERROR' },
          message: { type: 'string', example: 'Invalid request payload' },
          details: { type: 'object', additionalProperties: true }
        }
      }
    }
  };

  const orderSchema = {
    type: 'object',
    required: ['id', 'status', 'total'],
    properties: {
      id: { type: 'string', example: 'ord_a1b2c3d4e5f67890' },
      customer_id: { type: 'string' },
      restaurant_id: { type: 'string' },
      assigned_rider_id: { type: 'string', nullable: true },
      batched_with_order_id: { type: 'string', nullable: true },
      status: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
      },
      payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
      total: { type: 'number', example: 420 },
      eta_seconds: { type: 'integer', nullable: true },
      surge_multiplier: { type: 'number', example: 1.0 },
      delay_reason: { type: 'string', nullable: true },
      pickup: {
        type: 'object',
        properties: { lat: { type: 'number' }, lng: { type: 'number' } }
      },
      dropoff: {
        type: 'object',
        properties: { lat: { type: 'number' }, lng: { type: 'number' } }
      }
    }
  };

  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live Dispatch & Delivery API',
      version: '1.0.0',
      description:
        'High-concurrency food delivery API with idempotent order creation, async dispatch queue, spatial rider tracking, signed payment webhooks, SSE live tracking, and grounded tool-calling AI support.'
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT'
        }
      },
      schemas: {
        ErrorResponse: errorSchema,
        Order: orderSchema
      }
    },
    paths: {
      '/api/health': {
        get: {
          tags: ['Ops'],
          summary: 'Health check and subsystem counters',
          responses: { '200': { description: 'Healthy' } }
        }
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a customer, restaurant, rider, or admin',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'email', 'password', 'role'],
                  properties: {
                    name: { type: 'string' },
                    email: { type: 'string' },
                    password: { type: 'string' },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    capacity: { type: 'integer', minimum: 1 }
                  }
                }
              }
            }
          },
          responses: {
            '201': { description: 'Created with JWT token' },
            '409': { description: 'Email exists', content: { 'application/json': { schema: errorSchema } } }
          }
        }
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login and obtain JWT token',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: { email: { type: 'string' }, password: { type: 'string' } }
                }
              }
            }
          },
          responses: { '200': { description: 'Authenticated' } }
        }
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Create an order idempotently (status starts at PLACED)',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description: 'Client-generated idempotency key preventing duplicate orders on retry'
            }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          quantity: { type: 'integer' },
                          price: { type: 'number' }
                        }
                      }
                    },
                    dropoff: {
                      type: 'object',
                      properties: { lat: { type: 'number' }, lng: { type: 'number' } }
                    }
                  }
                }
              }
            }
          },
          responses: {
            '201': { description: 'Order placed', content: { 'application/json': { schema: orderSchema } } },
            '200': { description: 'Idempotent replay', content: { 'application/json': { schema: orderSchema } } },
            '409': { description: 'Idempotency conflict', content: { 'application/json': { schema: errorSchema } } }
          }
        },
        get: {
          tags: ['Orders'],
          summary: 'List orders visible to the authenticated actor',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Order list' } }
        }
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Fetch an order by ID',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Order object', content: { 'application/json': { schema: orderSchema } } },
            '404': { description: 'Not found', content: { 'application/json': { schema: errorSchema } } }
          }
        }
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order state (enforces state machine, payment, and role authorization)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                    reason: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Transitioned order', content: { 'application/json': { schema: orderSchema } } },
            '409': { description: 'Illegal state transition', content: { 'application/json': { schema: errorSchema } } }
          }
        }
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Realtime'],
          summary: 'Subscribe to live Server-Sent Events (SSE) order tracking and ETA updates',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' } }
          ],
          responses: {
            '200': { description: 'text/event-stream SSE stream' }
          }
        }
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest high-frequency rider GPS ping (5s interval; >60s silence marks rider offline)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_kmh: { type: 'number' }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'Ping accepted' } }
        }
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'Get active pending dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Pending offers list' } }
        }
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Atomically accept a dispatch offer within 30s window',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Offer expired, already assigned, or rider at capacity' }
          }
        }
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Receive HMAC-SHA256 signed payment webhook (idempotent by event id)',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string', example: 't=1735123456,v1=abcdef...' }
            }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                    data: {
                      type: 'object',
                      required: ['order_id', 'amount'],
                      properties: { order_id: { type: 'string' }, amount: { type: 'number' } }
                    }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Processed (or idempotent replay)' },
            '401': { description: 'Forged or expired signature' }
          }
        }
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          summary: 'Tool-calling AI support answering grounded questions and classifying ops delays',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Where is my order and why is it late?' }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'Grounded response with tool_calls trace' } }
        }
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval'],
          summary: 'Spawn test riders, restaurants, and customers near coordinates (gated by ENABLE_EVAL_HOOKS)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers', 'near'],
                  properties: {
                    riders: { type: 'integer' },
                    restaurants: { type: 'integer' },
                    customers: { type: 'integer' },
                    near: {
                      type: 'object',
                      properties: { lat: { type: 'number' }, lng: { type: 'number' } }
                    },
                    rider_capacity: { type: 'integer', default: 2 }
                  }
                }
              }
            }
          },
          responses: { '201': { description: 'Created actor IDs and JWT tokens' } }
        }
      }
    }
  };
}
