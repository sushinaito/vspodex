export type CommentOrder = 'relevance' | 'time';
export type YouTubeComment = {
  id: string;
  author: string;
  avatar: string | null;
  text: string;
  truncated: boolean;
  publishedAt: string;
  edited: boolean;
  likes: number;
  replyCount: number;
  repliesCursor?: string;
};
export type CommentsPage = {
  state: 'ok' | 'disabled' | 'unavailable' | 'limited';
  comments: YouTubeComment[];
  nextCursor?: string;
};
