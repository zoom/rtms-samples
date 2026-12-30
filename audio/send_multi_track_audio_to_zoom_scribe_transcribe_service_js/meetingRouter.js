import { initializeLiveScribeSession, cleanupMeeting, sendAudioChunk } from './scribeClient.js';

// RTMS participant IDs are local to a meeting. A restarted meeting can also
// have late packets and stop events from its previous stream.
export function registerMeetingHandlers(manager) {
  const meetings = new Map();

  function stop(meetingId) {
    meetings.delete(meetingId);
    cleanupMeeting(meetingId).catch((error) => {
      console.error('[ZoomScribe] Live session cleanup failed:', error.message);
    });
  }

  manager.on('meeting.rtms_started', ({ meeting_uuid: meetingId, rtms_stream_id: streamId }) => {
    if (!meetingId || !streamId) return;
    const previous = meetings.get(meetingId);
    if (previous?.streamId === streamId) return;
    if (previous) stop(meetingId);
    meetings.set(meetingId, { streamId, names: new Map() });
    initializeLiveScribeSession(meetingId);
  });

  manager.on('meeting.rtms_stopped', ({ meeting_uuid: meetingId, rtms_stream_id: streamId }) => {
    if (streamId && meetings.get(meetingId)?.streamId === streamId) stop(meetingId);
  });

  manager.on('audio', ({ meetingId, streamId, buffer, userId, userName, timestamp }) => {
    const meeting = meetings.get(meetingId);
    if (!meeting || meeting.streamId !== streamId) return;
    if (userId != null && userName) meeting.names.set(String(userId), userName);
    sendAudioChunk(buffer, meetingId, {
      userId,
      userName: userName || meeting.names.get(String(userId)) || null,
      timestamp
    });
  });

  manager.on('event', ({ meetingId, streamId, eventType, data }) => {
    const meeting = meetings.get(meetingId);
    if (!meeting || meeting.streamId !== streamId || eventType !== 3 || !data) return;
    for (const participant of Array.isArray(data.participants) ? data.participants : [data]) {
      if (participant?.user_id != null && participant.user_name) {
        meeting.names.set(String(participant.user_id), participant.user_name);
      }
    }
  });
}
