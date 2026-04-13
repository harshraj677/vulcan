import { Interview } from "../models/Interview.js";

/**
 * Ensures the total size of audio base64 data does not exceed 200 MB.
 * If the limit is exceeded, the oldest interviews will have their audioBase64 stripped.
 * 
 * 200 MB = 200 * 1024 * 1024 Bytes = 209,715,200 Bytes
 */
const MAX_AUDIO_SIZE_BYTES = 209715200; // 200 MB

export const enforceAudioStorageLimit = async () => {
  try {
    // 1. Calculate the total size of all audioBase64 strings in the database
    const pipeline = [
      {
        $match: { "questionsData.audioBase64": { $exists: true, $nin: [null, ""] } }
      },
      {
        $project: {
          audioSize: {
            $reduce: {
              input: "$questionsData",
              initialValue: 0,
              in: {
                $add: [
                  "$$value",
                  { $cond: [{ $ifNull: ["$$this.audioBase64", false] }, { $strLenBytes: "$$this.audioBase64" }, 0] }
                ]
              }
            }
          }
        }
      },
      {
        $group: {
          _id: null,
          totalSize: { $sum: "$audioSize" }
        }
      }
    ];

    const result = await Interview.aggregate(pipeline);
    const totalSize = result[0]?.totalSize || 0;

    if (totalSize > MAX_AUDIO_SIZE_BYTES) {
      // 2. We reached the limit! Find the absolute oldest interview to erase
      const oldestInterview = await Interview.findOne({ "questionsData.audioBase64": { $exists: true, $nin: [null, ""] } })
        .sort({ updatedAt: 1 })
        .select("_id");

      // 3. Strip the audioBase64 data to free storage
      if (oldestInterview) {
        await Interview.updateOne(
          { _id: oldestInterview._id },
          { 
            $unset: { 
              "questionsData.$[].audioBase64": "", 
              "questionsData.$[].audioURL": "" 
            } 
          }
        );
        console.log(`[Storage Manager] Reached limit (${(totalSize / 1024 / 1024).toFixed(2)} MB). Purged audio from oldest interview ${oldestInterview._id}.`);

        // 4. Run recursively just in case we are still over the 200MB limit (e.g. if one deletion wasn't enough)
        await enforceAudioStorageLimit();
      }
    }
  } catch (error) {
    console.error("[Storage Manager] Error enforcing audio storage limit:", error);
  }
};
