const { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { SQSClient, GetQueueAttributesCommand } = require('@aws-sdk/client-sqs');

// Keep real SDK commands so assertions cover the inputs written to S3 and SQS.
// Each test replaces client.send to avoid making network requests.

// Set environment variables before importing the handler
process.env.SUMMARY_BUCKET_NAME = 'test-bucket';
process.env.AlarmProcessingDlqUrl = 'https://sqs.us-east-1.amazonaws.com/123456789/alarm-processing-dlq';
process.env.SummaryEventDlqUrl = 'https://sqs.us-east-1.amazonaws.com/123456789/summary-event-dlq';

const { handler } = require('../src/index');

function mockS3GetObject(data) {
    S3Client.prototype.send = jest.fn(async(cmd) => {
        if (cmd instanceof GetObjectCommand) {
            return { Body: toStream(JSON.stringify(data)) };
        }
        if (cmd instanceof PutObjectCommand) {
            return {};
        }
        if (cmd instanceof ListObjectsV2Command) {
            // Mock empty list of objects for missing video detection
            return { Contents: [] };
        }
        throw new Error('Unknown command');
    });
    
    // Mock SQS client
    SQSClient.prototype.send = jest.fn(async(cmd) => {
        if (cmd instanceof GetQueueAttributesCommand) {
            // Mock DLQ with 0 messages
            return { Attributes: { ApproximateNumberOfMessages: '0' } };
        }
        throw new Error('Unknown SQS command');
    });
}

function toStream(str) {
    const { Readable } = require('stream');
    const s = new Readable();
    s.push(str);
    s.push(null);
    return s;
}

function writtenSummary() {
    const [command] = S3Client.prototype.send.mock.calls.find(([cmd]) => cmd instanceof PutObjectCommand);
    expect(command.input.Bucket).toBe('test-bucket');
    expect(command.input.ContentType).toBe('application/json');
    return JSON.parse(command.input.Body);
}

describe('summary-event-lambda', () => {
    beforeEach(() => {
        S3Client.prototype.send = jest.fn().mockRejectedValue(new Error('Unexpected S3 request'));
        SQSClient.prototype.send = jest.fn().mockRejectedValue(new Error('Unexpected SQS request'));
    });

    it('should create a new summary file if none exists', async() => {
        S3Client.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetObjectCommand) {
                const err = new Error('NoSuchKey');
                err.name = 'NoSuchKey';
                throw err;
            }
            if (cmd instanceof PutObjectCommand) {
                return {};
            }
            if (cmd instanceof ListObjectsV2Command) {
                // Mock empty list of objects for missing video detection
                return { Contents: [] };
            }
        });
        
        // Mock SQS client
        SQSClient.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetQueueAttributesCommand) {
                // Mock DLQ with 0 messages
                return { Attributes: { ApproximateNumberOfMessages: '0' } };
            }
        });
        const event = {
            Records: [{
                body: JSON.stringify({
                    EventId: 'evt1',
                    Timestamp: 1757246400000,
                    DeviceName: 'DeviceA',
                    EventType: 'motion'
                })
            }]
        };
        const res = await handler(event);
        expect(res.statusCode).toBe(200);
        expect(S3Client.prototype.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
        const summary = writtenSummary();
        expect(summary.metadata.totalEvents).toBe(1);
        expect(summary.eventCounts.motion).toBe(1);
        expect(summary.deviceCounts.DeviceA).toBe(1);
        expect(summary.events[0].EventId).toBe('evt1');
    });

    it('should update counters for event type and device', async() => {
        const summaryData = {
            metadata: {
                date: '2025-09-07',
                dateFormatted: '2025-09-07',
                lastUpdated: '2025-09-07T12:00:00.000Z',
                totalEvents: 1
            },
            eventCounts: { motion: 1 },
            deviceCounts: { DeviceA: 1 },
            hourlyCounts: { 12: 1 },
            events: [{ EventId: 'evt1', DeviceName: 'DeviceA', EventType: 'motion' }]
        };
        mockS3GetObject(summaryData);
        const event = {
            Records: [{
                body: JSON.stringify({
                    EventId: 'evt2',
                    Timestamp: 1757246400000,
                    DeviceName: 'DeviceA',
                    EventType: 'motion'
                })
            }]
        };
        const res = await handler(event);
        expect(res.statusCode).toBe(200);
        expect(S3Client.prototype.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
        const summary = writtenSummary();
        expect(summary.metadata.totalEvents).toBe(2);
        expect(summary.eventCounts.motion).toBe(2);
        expect(summary.deviceCounts.DeviceA).toBe(2);
        expect(summary.events.map(event => event.EventId)).toEqual(['evt1', 'evt2']);
    });

    it('should handle invalid event JSON gracefully', async() => {
        const event = {
            Records: [
                { body: '{invalid json}' }
            ]
        };
        const res = await handler(event);
        expect(res.statusCode).toBe(200);
        expect(S3Client.prototype.send).not.toHaveBeenCalled();
        expect(SQSClient.prototype.send).not.toHaveBeenCalled();
    });

    it('should detect missing video files and include them in summary', async() => {
        S3Client.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetObjectCommand) {
                // First call is for summary file (doesn't exist)
                if (cmd.input && cmd.input.Key && cmd.input.Key.includes('summary_')) {
                    const err = new Error('NoSuchKey');
                    err.name = 'NoSuchKey';
                    throw err;
                }
                // Subsequent calls are for JSON metadata - return motion events (not package)
                const jsonData = JSON.stringify({ triggers: [{ key: 'motion' }] });
                return {
                    Body: {
                        on(event, handler) {
                            if (event === 'data') handler(Buffer.from(jsonData));
                            if (event === 'end') handler();
                            return this;
                        }
                    }
                };
            }
            if (cmd instanceof PutObjectCommand) {
                return {};
            }
            if (cmd instanceof ListObjectsV2Command) {
                // Mock S3 objects with JSON metadata but missing video files
                return { 
                    Contents: [
                        {
                            Key: '2025-09-07/evt_123_1757246400000.json',
                            LastModified: new Date('2025-09-07T10:00:00Z'),
                            Size: 1024
                        },
                        {
                            Key: '2025-09-07/evt_456_1757246400000.json',
                            LastModified: new Date('2025-09-07T11:00:00Z'),
                            Size: 2048
                        },
                        {
                            Key: '2025-09-07/evt_789_1757246400000.json',
                            LastModified: new Date('2025-09-07T12:00:00Z'),
                            Size: 1536
                        },
                        {
                            Key: '2025-09-07/evt_789_1757246400000.mp4',
                            LastModified: new Date('2025-09-07T12:00:00Z'),
                            Size: 10485760
                        },
                        {
                            Key: '2025-09-07/summary_2025-09-07.json',
                            LastModified: new Date('2025-09-07T23:59:59Z'),
                            Size: 512
                        }
                    ]
                };
            }
        });
        
        // Mock SQS client with some DLQ messages
        SQSClient.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetQueueAttributesCommand) {
                // Mock different counts for different queues
                if (cmd.input.QueueUrl.includes('alarm-processing-dlq')) {
                    return { Attributes: { ApproximateNumberOfMessages: '2' } };
                } else if (cmd.input.QueueUrl.includes('summary-event-dlq')) {
                    return { Attributes: { ApproximateNumberOfMessages: '1' } };
                }
                return { Attributes: { ApproximateNumberOfMessages: '0' } };
            }
        });
        
        const event = {
            Records: [{
                body: JSON.stringify({
                    EventId: 'evt1',
                    Timestamp: 1757246400000, // 2025-09-07 timestamp to match mock data
                    DeviceName: 'DeviceA',
                    EventType: 'motion'
                })
            }]
        };
        
        const res = await handler(event);
        
        expect(res.statusCode).toBe(200);
        const summary = writtenSummary();
        expect(summary.metadata.missingVideoCount).toBe(2);
        expect(summary.metadata.dlqMessageCount).toBe(3);
        expect(summary.dlqCounts).toEqual({ AlarmProcessingDLQ: 2, SummaryEventDLQ: 1 });
        expect(summary.missingVideoEvents.map(event => event.eventId).sort()).toEqual(['123', '456']);
        
        // Verify the S3 operations were called as expected
        const s3Calls = S3Client.prototype.send.mock.calls;
        // GetObject (summary), ListObjects (missing videos), GetObject (evt_123), GetObject (evt_456), 
        // ListObjects (UTC folder 1), ListObjects (UTC folder 2), PutObject
        expect(s3Calls.length).toBeGreaterThanOrEqual(5); // At least 5 calls, may be more for JSON metadata reads
        expect(s3Calls[0][0]).toBeInstanceOf(GetObjectCommand); // Summary file
        expect(s3Calls[1][0]).toBeInstanceOf(ListObjectsV2Command); // List for missing videos
        
        // Verify the SQS operations were called as expected
        const sqsCalls = SQSClient.prototype.send.mock.calls;
        expect(sqsCalls.length).toBe(2); // One call for each DLQ
        expect(sqsCalls[0][0]).toBeInstanceOf(GetQueueAttributesCommand);
        expect(sqsCalls[1][0]).toBeInstanceOf(GetQueueAttributesCommand);
    });

    it('should exclude package events from missing video count', async() => {
        S3Client.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetObjectCommand) {
                // First call: no existing summary
                if (cmd.input && cmd.input.Key && cmd.input.Key.includes('summary_')) {
                    const err = new Error('NoSuchKey');
                    err.name = 'NoSuchKey';
                    throw err;
                }
                // Subsequent calls: return alarm data for package/motion events
                const key = cmd.input && cmd.input.Key ? cmd.input.Key : '';
                let jsonData;
                if (key.includes('evt_package')) {
                    // Package event - should be excluded from missing video count
                    jsonData = JSON.stringify({ triggers: [{ key: 'package' }] });
                } else if (key.includes('evt_motion')) {
                    // Motion event - should be included in missing video count
                    jsonData = JSON.stringify({ triggers: [{ key: 'motion' }] });
                } else {
                    jsonData = JSON.stringify({ triggers: [{ key: 'motion' }] });
                }
                return {
                    Body: {
                        on(event, handler) {
                            if (event === 'data') handler(Buffer.from(jsonData));
                            if (event === 'end') handler();
                            return this;
                        }
                    }
                };
            }
            if (cmd instanceof PutObjectCommand) {
                return {};
            }
            if (cmd instanceof ListObjectsV2Command) {
                // Mock S3 objects with one package event and one motion event, both missing videos
                return { 
                    Contents: [
                        {
                            Key: '2025-09-07/evt_package_1757246400000.json',
                            LastModified: new Date('2025-09-07T10:00:00Z'),
                            Size: 1024
                        },
                        {
                            Key: '2025-09-07/evt_motion_1757246400001.json',
                            LastModified: new Date('2025-09-07T11:00:00Z'),
                            Size: 2048
                        }
                    ]
                };
            }
        });
        
        // Mock SQS client
        SQSClient.prototype.send = jest.fn(async(cmd) => {
            if (cmd instanceof GetQueueAttributesCommand) {
                return { Attributes: { ApproximateNumberOfMessages: '0' } };
            }
        });
        
        const event = {
            Records: [{
                body: JSON.stringify({
                    EventId: 'evt1',
                    Timestamp: 1757246400000,
                    DeviceName: 'DeviceA',
                    EventType: 'motion'
                })
            }]
        };
        
        const res = await handler(event);
        
        // Verify successful execution
        expect(res.statusCode).toBe(200);
        
        const summary = writtenSummary();
        expect(summary.metadata.missingVideoCount).toBe(1);
        expect(summary.missingVideoEvents[0].jsonFile).toContain('evt_motion');
    });
});
