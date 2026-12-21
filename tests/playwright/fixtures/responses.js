export const query = 'How to install a plugin in WordPress';
export const answer = 'Open Plugins, choose Add New, then install the plugin.';
export const postId = 424242;
export const tooltipId = '111456';
export const tooltipTitle =
  'i have 7 items in the cart that dont really exist how do i get rid of them';
export const tooltipAnswer = 'Help Center tooltip fixture article.';

export const multiSearch = {
  results: [{
    grouped_hits: [{
      hits: [{
        document: { post_id: postId, post_content: `<p>${answer}</p>` },
        text_match_info: { tokens_matched: query.split(/\s+/).length, fields_matched: 1 },
      }],
    }],
  }],
};

export const tooltipSearch = {
  title: { rendered: tooltipTitle },
  content: { rendered: `<p>${tooltipAnswer}</p>` },
};

export const history = (feedbackSubmitted = null) => [{
  postId,
  searchInput: query,
  resultContent: `<p>${answer}</p>`,
  feedbackSubmitted,
}];
